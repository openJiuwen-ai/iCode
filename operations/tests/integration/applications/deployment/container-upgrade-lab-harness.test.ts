// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { packAccountAccess } from '../../../../../business/foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../../../business/foundation/account-access/src/service/pack.js'
import { packClientConfiguration } from '../../../../../business/foundation/client-configuration/pack.js'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { labPlatformArtifact, reversionPluginArtifact, labVersions } from '../../../support/applications/deployment/container-upgrade-lab-artifacts.js'
import { labBootstrapPlan, labEnvironmentPlugins, labFaultMatches, labHeartbeatReport, labInstallCatalog } from '../../../support/applications/deployment/container-upgrade-lab-server.js'
import { resolveEnvironmentPlugins } from '../../../../applications/deployment/src/environment-plugins.js'
import { createClientInstallPlan } from '../../../../applications/deployment/src/runtime/client-installation-selection.js'
import { AIRGAP_AUDIT_CHECKS } from '../../../support/applications/deployment/airgap-dual-repo-readiness-audit.js'
import { describePlugin } from '../../../../../engineering/release/plugin-release.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import declaredVersions from '../../../../../engineering/release/versions.json' with { type: 'json' }

const exec = promisify(execFile)
const directory = fileURLToPath(new URL('../../../system/applications/deployment/', import.meta.url))
await readFile(new URL('../../../system/applications/deployment/container_upgrade_lab.py', import.meta.url))
await readFile(new URL('../../../system/applications/deployment/container_upgrade_scenarios.py', import.meta.url))
async function python(source: string, timeout = 20_000) {
  return exec('python3', ['-c', `import sys; sys.path.insert(0,sys.argv[1]);\n${source}`, directory], { timeout })
}

caseTest('U16 requires the seeded account after a cold rollback refreshes the Service dependency', {
  category: 'harness', reason: 'A heartbeat can still report the stopped Service after recovery. Other failures and a lost account must fail the scenario.',
}, async () => {
  await python(`
from container_upgrade_scenarios import ProductFailure, u16_genesis_schema_jump_and_cold_rollback
pending = {"status": 503, "body": {"error": "account-access requires running service account-access-server@>=4.0.15-0 <5.0.0-0"}}
def logged_in(name):
    return {"status": 200, "body": {"result": {"account": {"username": name}}}}
class Lab:
    seeded_accounts = [{"username": "seed", "nodeId": "one"}]
    fixtures = {"versions": {"a": "1", "b": "2", "d": "4"}}
    def __init__(self, replies):
        self.replies = iter(replies)
        self.sql = iter(["", "0", "1", "0001_initial_records"])
    def local(self, path, body):
        if body == {"op": "flush"}:
            return {"status": 200}
        assert path == "/api/bundles/account-access/call" and body == {"action": "status"}
        return next(self.replies)
    def pg_exec(self, sql):
        return next(self.sql)
    def server_rows(self, node):
        return [{"id": "seed-one"}]
    def deploy_server(self, targets, expect_rolled_back=False):
        pass
    def manage(self, path, request):
        return {"status": 200, "body": {"body": {"baseline": True}}}
    def wait(self, check, description, timeout):
        assert timeout == 35
        for _ in range(2):
            result = check()
            if result:
                return result
        raise ProductFailure(description)
u16_genesis_schema_jump_and_cold_rollback(Lab([pending, logged_in("seed")]))
for invalid in ([pending, pending], [logged_in("other")], [{"status": 503, "body": {"error": "other"}}], [{"status": 401}]):
    lab = Lab([*invalid, logged_in("seed")])
    try:
        u16_genesis_schema_jump_and_cold_rollback(lab)
    except ProductFailure:
        assert next(lab.replies) == logged_in("seed")
        continue
    raise AssertionError("invalid rollback accepted")
`)
})

caseTest('U17 verifies the first transaction even after a second target is prepared', {
  category: 'harness', reason: 'Reproduces the online and cold-start races between durable completion and the next heartbeat.',
}, async () => {
  await python(`
from types import SimpleNamespace
from container_upgrade_scenarios import ROOT, ProductFailure, require_applied_first_hop
target = 'a' * 64
second = 'b' * 64
for index in (1, 2):
    path = f"{ROOT}/installation/transactions/{target}/record.json"
    record = {"target": {"id": target}, "phase": "applied"}
    lab = SimpleNamespace(
        exists=lambda name, i: name == path and i == index,
        read=lambda name, i: record,
        current=lambda i: {"target": {"id": second}, "phase": "prepared"},
        wait=lambda check, description, timeout: m_require(check(), description),
    )
    def m_require(done, message):
        if not done:
            raise AssertionError(message)
    require_applied_first_hop(lab, index, target, 60)
    for identity, phase in [(second, "applied"), (target, "rolled-back"), (target, "failed")]:
        record = {"target": {"id": identity}, "phase": phase}
        try:
            require_applied_first_hop(lab, index, target, 60)
        except ProductFailure:
            continue
        raise AssertionError("unverified first hop was accepted")
`)
})

caseTest('container upgrade lab creates executable failing fixtures without modifying baseline artifacts', {
  category: 'harness', reason: 'Executes generated candidate code in independent Node processes so a mislabeled failure fixture cannot silently exercise a successful upgrade.',
}, async () => {
  const baseline = { componentId: 'client-core', version: '1.0.0', files: { 'core/index.js': Buffer.from('console.log("baseline-executed")').toString('base64') } }
  const original = structuredClone(baseline)
  const next = labPlatformArtifact(baseline, 'b')
  assert.match((await exec(process.execPath, ['--input-type=module', '-e', Buffer.from(next.files['core/index.js']!, 'base64').toString()])).stdout, /baseline-executed/)
  const bad = labPlatformArtifact(baseline, 'bad')
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', Buffer.from(bad.files['core/index.js']!, 'base64').toString()]), (error: any) =>
    error.code === 1 && error.stderr.includes('upgrade-lab-candidate-startup-failure') && !error.stdout.includes('baseline-executed'))
  assert.deepEqual(baseline, original)
  assert.notEqual(sha256(Buffer.from(JSON.stringify(next))), sha256(Buffer.from(JSON.stringify(bad))))
  for (const [componentId, entry, message] of [['client-daemon', 'daemon/index.js', 'daemon'], ['client-web-gateway', 'ui/server.js', 'gateway']]) {
    const broken = labPlatformArtifact({ componentId, files: { [entry!]: Buffer.from('console.log("unexpected-start")').toString('base64') } }, 'bad')
    await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', Buffer.from(broken.files[entry!]!, 'base64').toString()]), (error: any) =>
      error.code === 1 && error.stderr.includes(`upgrade-lab-${message}-startup-failure`) && !error.stdout.includes('unexpected-start'))
  }
})

caseTest('container upgrade lab drops only the intended applied acknowledgement and isolates device sessions', {
  category: 'harness', reason: 'Prevents a generic heartbeat disconnect from falsely proving that a committed result acknowledgement was lost.',
}, () => {
  const fault = { id: 'ack', match: '/api/node/heartbeat', kind: 'drop-response' as const, sourceIps: ['192.0.2.2'], sessionId: 'case-a', report: { targetId: 'a'.repeat(64), phase: 'applied' } }
  const report = (phase: string, targetId = fault.report.targetId) =>
    labHeartbeatReport(fault.match, Buffer.from(JSON.stringify({ clientUpdateReport: { targetId, phase } })))
  for (const body of [{}, { report: fault.report }]) {
    assert.equal(labFaultMatches(fault, fault.match, labHeartbeatReport(fault.match, Buffer.from(JSON.stringify(body))), '192.0.2.2', 'case-a'), false)
  }
  assert.equal(labHeartbeatReport('/api/node/heartbeat-extra', Buffer.from(JSON.stringify({ clientUpdateReport: fault.report }))), undefined)
  assert.equal(labFaultMatches(fault, fault.match, report('applied'), '192.0.2.2', 'case-a'), true)
  for (const phase of ['preparing', 'prepared', 'applying', 'rolled-back']) assert.equal(labFaultMatches(fault, fault.match, report(phase), '192.0.2.2', 'case-a'), false)
  assert.equal(labFaultMatches(fault, fault.match, report('applied', 'b'.repeat(64)), '192.0.2.2', 'case-a'), false)
  assert.equal(labFaultMatches(fault, fault.match, report('applied'), '192.0.2.3', 'case-a'), false)
  assert.equal(labFaultMatches(fault, fault.match, report('applied'), '192.0.2.2', 'case-b'), false)
  assert.equal(labFaultMatches({ ...fault, times: 0 }, fault.match, report('applied'), '192.0.2.2', 'case-a'), false)
})

caseTest('container upgrade lab retains repair-required and business failures as independent facts', {
  category: 'harness', reason: 'A failed business probe must not disappear into installation verification, and an unverified recovery must never be projected as ordinary failure or success.',
}, async () => {
  const result = await python(`
import json,types
import container_upgrade_lab as m
lab=object.__new__(m.Lab);lab.clients=[{'name':'client','expected_target':'target'}]
lab.node=lambda *args: types.SimpleNamespace(stdout=json.dumps({'schema':2,'current':{'target':{'id':'target'}}}))
lab.exists=lambda *args: True
lab.read=lambda *args: {'phase':'repair-required','target':{'id':'target'},'recoveryError':'baseline missing'}
assert lab.current()['phase']=='repair-required'
assert lab.current()['transaction']['recoveryError']=='baseline missing'
lab.wait=lambda read,*args: read()
assert lab.terminal()['phase']=='repair-required'
lab.expected_data={'keep':True}
lab.read=lambda *args: lab.expected_data
lab.local=lambda *args,**kwargs: {'status':500,'body':{'error':'business data corrupt'}}
lab.assert_data_retained()
try: lab.assert_business_healthy()
except m.ProductFailure: pass
else: raise AssertionError('business error silently became healthy')
seen=[]
def local(path,*args,**kwargs):
 seen.append(path)
 if path=='/health': return {'status':200,'body':{'businessReady':seen.count(path)>1}}
 return {'status':500,'body':{'error':'business data corrupt'}}
def wait(read,*args):
 assert not read(), 'base readiness must not imply business readiness'
 assert read(), 'business startup can finish independently'
lab.local=local;lab.wait=wait
try: lab.assert_business_healthy()
except m.ProductFailure as error: assert 'business data corrupt' in str(error)
else: raise AssertionError('startup wait hid the real business failure')
assert seen==['/health','/health','/api/bundles/upgrade-lab-probe/call']
print('independent facts verified')
`)
  assert.match(result.stdout, /independent facts verified/)
})

caseTest('container upgrade lab renews its own session before expiry and never retries a rejected product request', {
  category: 'harness', reason: 'Keeps long shared-Control runs independent of the fixture administrator access-token lifetime while retaining genuine authorization failures.',
}, async () => {
  const result = await python(`
import container_upgrade_lab as m
lab=object.__new__(m.Lab);lab.control='http://fixture';lab.token='old';lab.refresh_token='renew';lab.session_renew_at=0
calls=[]
def request(url,value=None,token=None):
 calls.append((url,value,token))
 if url.endswith('/api/auth/refresh'):
  assert value=={'refreshToken':'renew'}
  return {'status':200,'body':{'accessToken':'new','refreshToken':'next'}}
 return {'status':401,'body':{'error':'unauthorized'}}
m.http=request
assert lab.api('/protected')['status']==401
assert len(calls)==2 and calls[1][2]=='new' and lab.refresh_token=='next'
assert lab.api('/protected')['status']==401 and len(calls)==3
lab.session_renew_at=0
assert lab.api('/public',token=False)['status']==401 and len(calls)==4 and calls[-1][2] is None
print('session lifetime isolated without product retries')
`)
  assert.match(result.stdout, /without product retries/)
})

caseTest('container upgrade lab rejects a repeated real installer invocation even when its final version is unchanged', {
  category: 'harness', reason: 'Version equality cannot prove idempotency; inspect independent executable receipts and reject a new apply process for a terminal target.',
}, async () => {
  const result = await python(`
import container_upgrade_lab as m
lab=object.__new__(m.Lab);lab.record=lambda *args,**kwargs: None
before=[{'action':'apply','pid':10,'targetId':'target'}]
lab.executions=lambda *args: before+[{'action':'recover','pid':11,'targetId':'target'}]
lab.assert_not_reexecuted('target',before)
lab.executions=lambda *args: before+[{'action':'apply','pid':12,'targetId':'target'}]
try: lab.assert_not_reexecuted('target',before)
except m.ProductFailure: pass
else: raise AssertionError('repeated installation incorrectly passed')
print('actual invocation counts verified')
`)
  assert.match(result.stdout, /actual invocation counts verified/)
})

caseTest('container upgrade lab binds reinstall baselines to immutable bootstrap transport and rejects changed fixtures', {
  category: 'harness', reason: 'Runs the actual bootstrap transport adapter with different local baselines; fixture corruption and invalid baseline identities cannot become valid install plans.',
}, () => {
  const content = { schemaVersion: 2, artifacts: [{ componentId: 'client-core', sha256: 'a'.repeat(64) }], transport: { app: { sha256: 'b'.repeat(64) } } }
  const first = { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }
  const selected = labBootstrapPlan({ a: first }, 'a', 'c'.repeat(64))
  const { planId, ...payload } = selected
  assert.equal(sha256(Buffer.from(JSON.stringify(payload))), planId)
  assert.deepEqual(selected.transport, content.transport)
  assert.deepEqual(first, { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) })
  assert.throws(() => labBootstrapPlan({ a: { ...first, transport: {} } }, 'a'), /fixture was changed/)
  assert.throws(() => labBootstrapPlan({ a: first }, 'a', 'invalid'), /invalid.*baseline/)
})

caseTest('container upgrade lab reports every failed case, retains evidence failures and cleans after interruption', {
  category: 'harness', reason: 'Runs the real laboratory coordinator against an owned in-memory environment adapter; failures must not turn into passes or stop the remaining matrix.',
  skip: process.platform !== 'linux' && 'Linux container controller requires POSIX workspace locks and process deadlines',
}, async () => {
  const result = await python(`
import tempfile,json,pathlib
import container_upgrade_lab as m
import container_upgrade_scenarios as s
def product(_): raise m.ProductFailure('actual mismatch')
def unsupported(_): raise m.UnsupportedScenario('not implemented')
def clean(_): pass
class FakeLab:
 def __init__(self,workspace,directory,scenario,keep):
  self.directory=pathlib.Path(directory); self.directory.mkdir(parents=True); self.stage='scenario'; self.containers=[]; self.scenario=scenario
 def setup(self): pass
 def capture(self):
  if self.scenario.id=='evidence': raise RuntimeError('journal unavailable')
 def cleanup(self):
  (self.directory/'cleaned').write_text('yes')
  return [{'error':'cleanup failed'}] if self.scenario.id=='cleanup' else []
with tempfile.TemporaryDirectory() as root:
 p=pathlib.Path(root); (p/'source').mkdir(); (p/'inputs').mkdir(); (p/'inputs/fixtures.json').write_text('{}'); (p/'source-inputs.json').write_text('{}')
 s.SCENARIOS=[m.Scenario('failure',1,'failure',product),m.Scenario('unsupported',2,'unsupported',unsupported),m.Scenario('evidence',3,'evidence',clean),m.Scenario('cleanup',4,'cleanup',clean),m.Scenario('pass',5,'pass',clean)]
 m.Lab=FakeLab; sys.argv=['lab','run','--workspace',root,'--server-mode','isolated']
 assert m.main()==1
 report=json.loads(next((p/'runs').glob('*/report.json')).read_text())
 statuses={r['id']:r['status'] for r in report['results']}
 assert statuses=={'failure':'failed','unsupported':'unsupported','evidence':'evidence-error','cleanup':'cleanup-error','pass':'passed'}, statuses
 assert len(list((p/'runs').glob('*/*/cleaned')))==5
print('coordinator results verified')
`)
  assert.match(result.stdout, /coordinator results verified/)
})

caseTest('container upgrade lab cleanup refuses another owner and keeps repeated cleanup idempotent', {
  category: 'harness', reason: 'Exercises actual ownership checks with controlled Docker responses; cleanup must never delete an unrelated container or network.',
}, async () => {
  const result = await python(`
import tempfile,pathlib,subprocess
import container_upgrade_lab as m
with tempfile.TemporaryDirectory() as root:
 lab=object.__new__(m.Lab); lab.directory=pathlib.Path(root); lab.events=[]; lab.identity='teams-ul-0123456789ab'; lab.network=lab.identity+'-net'; lab.containers=[lab.identity+'-pg']
 calls=[]
 def foreign(*args,**kwargs):
  calls.append(args)
  return subprocess.CompletedProcess(args,0,'another-owner\\n','')
 lab.docker=foreign
 errors=lab.cleanup()
 assert len(errors)==2,errors
 assert not any('rm' in args for args in calls),calls
 calls.clear()
 def missing(*args,**kwargs):
  calls.append(args); return subprocess.CompletedProcess(args,1,'','Error response from daemon: '+('No such container: '+args[2] if args[0]=='container' else 'network '+args[2]+' not found'))
 lab.docker=missing
 assert lab.cleanup()==[]
 assert not any('rm' in args for args in calls),calls
 def disconnected(*args,**kwargs):
  return subprocess.CompletedProcess(args,1,'','Cannot connect to Docker daemon: socket: No such file or directory')
 lab.docker=disconnected
 assert len(lab.cleanup())==2,'daemon failure must not count as successful cleanup'
print('ownership isolation verified')
`)
  assert.match(result.stdout, /ownership isolation verified/)
})

caseTest('container upgrade lab cannot accept a selected version with the wrong artifact digest', {
  category: 'harness', reason: 'A negative control for the independent installation verifier; a correct version label with incorrect bytes must fail.',
}, async () => {
  const result = await python(`
import container_upgrade_lab as m
lab=object.__new__(m.Lab)
lab.fixtures={'versions':{'b':'1.2.0'}}
lab.read=lambda path,index=0: {'components':[{'componentId':'client-core','version':'1.2.0','sha256':'wrong'}]} if path.endswith('platform-components.json') else []
lab.release=lambda component,version: {'sha256':'expected'}
try: lab.verify_version(['client-core'],'b')
except m.ProductFailure as e: assert 'differs' in str(e)
else: raise AssertionError('wrong artifact incorrectly passed')
print('independent digest verification checked')
`)
  assert.match(result.stdout, /independent digest verification checked/)
})

caseTest('container upgrade lab rejects unavailable container logs as an evidence failure', {
  category: 'harness', reason: 'The experiment must preserve capture diagnostics and fail explicitly when Docker cannot supply the required container logs.',
}, async () => {
  const result = await python(`
import tempfile,pathlib,subprocess
import container_upgrade_lab as m
with tempfile.TemporaryDirectory() as root:
 lab=object.__new__(m.Lab); lab.directory=pathlib.Path(root); lab.events=[]; lab.legacy_host=None; lab.clients=[{'name':'teams-ul-0123456789ab-client1'}]
 def docker(*args,**kwargs):
  if args[0]=='logs': return subprocess.CompletedProcess(args,1,'','container log permission denied')
  if args[0]=='exec' and 'node' in args: return subprocess.CompletedProcess(args,0,'{}','')
  return subprocess.CompletedProcess(args,0,'','')
 lab.docker=docker
 try: lab.capture()
 except m.EnvironmentFailure as e: assert 'container log capture failed' in str(e),e
 else: raise AssertionError('unavailable container log incorrectly accepted')
 assert 'permission denied' in (pathlib.Path(root)/'client1/container.log').read_text()
print('container log capture failure verified')
`)
  assert.match(result.stdout, /container log capture failure verified/)
})

caseTest('container upgrade lab balances measured long cases without duplicating or dropping work', {
  category: 'harness', reason: 'Uses an uneven prior timing receipt to verify eight-lane scheduling improves the longest lane while preserving every scenario exactly once.',
}, async () => {
  const result = await python(`
import tempfile,pathlib,json,datetime
import container_upgrade_lab as m
with tempfile.TemporaryDirectory() as root:
 p=pathlib.Path(root)/'timings.json'; start=datetime.datetime(2026,1,1,tzinfo=datetime.timezone.utc)
 durations=[120,110,100,90,80,70,60,50,40]
 cases=[m.Scenario(str(i),1,str(i),None) for i in range(len(durations))]
 p.write_text(json.dumps({'results':[{'id':str(i),'startedAt':start.isoformat(),'finishedAt':(start+datetime.timedelta(seconds=n)).isoformat()} for i,n in enumerate(durations)]}))
 lanes=m.schedule_cases(cases,8,p)
 assert len(lanes)==8
 ids=[c['id'] for lane in lanes for c in lane['cases']]
 assert len(ids)==len(set(ids))==len(cases)
 assert set(ids)=={c.id for c in cases}
 assert max(lane['estimatedSeconds'] for lane in lanes)<=120,lanes
 assert all(c['measured'] for lane in lanes for c in lane['cases'])
 fresh=m.schedule_cases([m.Scenario('short',1,'admission',None),m.Scenario('long',6,'rollback',None)],1,pathlib.Path(root)/'missing.json')
 assert [c['id'] for c in fresh[0]['cases']]==['long','short'],fresh
 assert not any(c['measured'] for c in fresh[0]['cases'])
 p.write_text(json.dumps({'results':[{'id':'short','startedAt':start.isoformat(),'finishedAt':(start+datetime.timedelta(seconds=300)).isoformat()}]}))
 overridden=m.schedule_cases([m.Scenario('short',1,'admission',None),m.Scenario('long',6,'rollback',None)],1,p)
 assert [c['id'] for c in overridden[0]['cases']]==['short','long'],overridden
print('duration-balanced scheduling verified')
`)
  assert.match(result.stdout, /duration-balanced scheduling verified/)
})

caseTest('container upgrade lab actually runs eight independent cases concurrently and retains a failed lane', {
  category: 'harness', reason: 'Eight child processes rendezvous at a real filesystem barrier; a serial or incomplete implementation cannot satisfy it, and one failing case must remain failed.',
  skip: process.platform !== 'linux' && 'requires Linux process lanes and POSIX deadlines',
}, async () => {
  const result = await python(`
import tempfile,pathlib,json,time
import container_upgrade_lab as m
import container_upgrade_scenarios as s
class FakeLab:
 def __init__(self,workspace,directory,scenario,keep):
  self.workspace=pathlib.Path(workspace); self.directory=pathlib.Path(directory); self.directory.mkdir(parents=True); self.stage='scenario'; self.containers=[]; self.scenario=scenario
 def setup(self): pass
 def capture(self): pass
 def cleanup(self): return []
def rendezvous(lab):
 barrier=lab.workspace/'barrier'; barrier.mkdir(exist_ok=True); (barrier/lab.scenario.id).touch()
 end=time.monotonic()+5
 while len(list(barrier.iterdir()))<8:
  if time.monotonic()>end: raise m.ProductFailure('eight cases never overlapped')
  time.sleep(.01)
 if lab.scenario.id=='case0': raise m.ProductFailure('retained parallel failure')
with tempfile.TemporaryDirectory() as root:
 p=pathlib.Path(root); (p/'source').mkdir(); (p/'inputs').mkdir(); (p/'inputs/fixtures.json').write_text('{}'); (p/'source-inputs.json').write_text('{}')
 s.SCENARIOS=[m.Scenario('case'+str(i),1,str(i),rendezvous) for i in range(8)]
 m.Lab=FakeLab; sys.argv=['lab','run','--workspace',root,'--jobs','8','--server-mode','isolated']
 assert m.main()==1
 report=json.loads(next((p/'runs').glob('*/report.json')).read_text())
 assert len(report['results'])==8 and not report['notRun']
 assert sum(r['status']=='passed' for r in report['results'])==7,report
 assert next(r for r in report['results'] if r['id']=='case0')['error']=='retained parallel failure'
print('eight real concurrent lanes verified')
`)
  assert.match(result.stdout, /eight real concurrent lanes verified/)
})

caseTest('container upgrade lab requires actual fault reachability and covers all U01-U18 scenario groups', {
  category: 'harness', reason: 'Verifies the controller rejects an armed but unreached fault and maintains exact U01-U18 scenario coverage across all four business groups.',
}, async () => {
  const result = await python(`
import tempfile,pathlib
import container_upgrade_lab as m
from container_upgrade_scenarios import SCENARIOS
assert {s.group for s in SCENARIOS}==set(range(1,5))
assert len(SCENARIOS) >= 18
assert [s.id.split('-')[0] for s in SCENARIOS] == [f'U{i:02d}' for i in range(1, len(SCENARIOS) + 1)]
assert len({s.id for s in SCENARIOS}) == len(SCENARIOS)
assert all(callable(s.action) for s in SCENARIOS)
with tempfile.TemporaryDirectory() as root:
 lab=object.__new__(m.Lab); lab.directory=pathlib.Path(root); lab.events=[]; lab.stage='scenario'
 lab.manage=lambda path: {'body':[{'event':'fault.armed','id':'unused'}]}
 lab.wait=lambda read,description,timeout=0: m.Lab.wait(lab,read,description,.01)
 try: lab.fault_hit('unused')
 except m.ProductFailure: pass
 else: raise AssertionError('unreached fault incorrectly passed')
print('fault reachability verified')
`)
  assert.match(result.stdout, /fault reachability verified/)
})

caseTest('container upgrade lab catalog solves 3-seed reinstall preserving optional owner plugin and disabled state', {
  category: 'harness', reason: 'Verifies reversioned foundation/skill/optional/disabled releases solve through production createClientInstallPlan for both fresh install and cover reinstall.',
}, async () => {
  const mkPlugin = (id: string, version: string, extra: Record<string, unknown> = {}) => {
    const bundle = reversionPluginArtifact({
      manifest: { id, version: '1.0.0', hostApi: '4', business: 'business.js', contract: 'contract.json', contributions: [], dependencies: [], ...extra },
      files: { 'contract.json': '{}', 'business.js': 'var version = "1.0.0";\nexport { version };\nexport default () => {};' },
    }, version)
    const bytes = Buffer.from(JSON.stringify(bundle))
    return { bundle, bytes, release: describePlugin(bytes, { artifact: 'artifact.json', publisher: id === 'owner-delivery-client' ? 'Ordinary Owner' : 'icode-teams-official' }) }
  }
  const versionA = labVersions.a, versionB = labVersions.b
  const releases: any[] = []
  const artifactsByKey: Record<string, any[]> = {}
  const plans: Record<string, any> = {}
  for (const [key, ver] of [['a', versionA], ['b', versionB]] as const) {
    const platforms = ['client-core', 'client-daemon', 'client-web-gateway', 'client-ui', 'client-cli', 'control-cli', 'client-installer'].map(componentId => ({
      componentId, version: ver, type: 'platform' as const, hostApi: 'component-v1', publisher: 'icode-teams-official',
      dependencies: [],
      ...(['client-core', 'client-ui', 'client-installer'].includes(componentId) ? { supportedUiApis: ['5', '6', '7', '8', '9'] } : componentId === 'client-cli' ? { supportedUiApis: ['9'] } : {}),
      sha256: sha256(Buffer.from(`${componentId}@${ver}`)), size: 64, artifact: 'artifact.json',
    }))
    const account = mkPlugin('account-access', ver, { hostApi: '5', uiApi: '8', sourceKind: 'teams', startup: 'optional', clientInstall: { default: true, platforms: ['linux-x64'], capabilities: ['account'] } })
    const config = mkPlugin('client-configuration', ver, { hostApi: '6', uiApi: '3', sourceKind: 'teams', startup: 'optional', dependencies: [{ componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' }], clientInstall: { default: true, platforms: ['linux-x64'], capabilities: ['client-configuration'] } })
    const probe = mkPlugin('upgrade-lab-probe', ver, { dependencies: [{ componentId: 'skill-teams-collaboration', range: '>=1.0.0-0 <2.0.0-0', host: 'resource' }], clientInstall: { default: true, platforms: ['linux-x64'], capabilities: [] } })
    const disabled = mkPlugin('upgrade-lab-disabled', ver, { clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] } })
    const owner = mkPlugin('owner-delivery-client', ver)
    const skill = {
      componentId: 'skill-teams-collaboration', version: ver, type: 'skill' as const, hostApi: 'skill-v1',
      publisher: 'icode-teams-official', dependencies: [{ componentId: 'client-core', range: '>=1.0.0-0 <2.0.0-0', host: 'core' }],
      artifact: 'artifact.json', sha256: sha256(Buffer.from(`skill@${ver}`)), size: 96,
    }
    const selected = [...platforms, account.release, config.release, probe.release, disabled.release, owner.release, skill]
    releases.push(...selected)
    artifactsByKey[key] = selected
    const content = {
      schemaVersion: 2, environment: 'test', platform: 'linux-x64', version: ver,
      artifacts: selected.map(r => ({ ...r, url: `http://127.0.0.1:47831/client-artifacts/sha256/${r.sha256}` })),
      transport: {
        app: { fileName: 'app.zip', sha256: '1'.repeat(64), size: 128, url: `http://127.0.0.1:47831/client-artifacts/sha256/${'1'.repeat(64)}` },
        node: { fileName: 'runtime.tar.gz', version: process.versions.node, sha256: '2'.repeat(64), size: 256, url: `http://127.0.0.1:47831/client-artifacts/sha256/${'2'.repeat(64)}` },
      },
    }
    plans[key] = { ...content, planId: sha256(Buffer.from(JSON.stringify(content))) }
  }
  const knownLabCatalog = [
    { id: 'account-access', client: 'account-access', service: 'account-access-server' },
    { id: 'client-configuration', client: 'client-configuration' },
  ]
  const environmentPolicy = resolveEnvironmentPlugins(labEnvironmentPlugins, knownLabCatalog)
  assert.deepEqual(environmentPolicy.defaultClientComponents, ['account-access', 'client-configuration'])
  assert.throws(
    () => resolveEnvironmentPlugins({ ...labEnvironmentPlugins, config: { 'upgrade-lab-probe': {} } }, knownLabCatalog),
    /unknown environment plugin: upgrade-lab-probe/,
  )
  assert.throws(
    () => resolveEnvironmentPlugins({ ...labEnvironmentPlugins, defaults: ['account-access'] } as unknown as typeof labEnvironmentPlugins, knownLabCatalog),
    /plugins\.defaults is removed/,
  )
  const modelB = labInstallCatalog({ versions: labVersions, plans, artifacts: artifactsByKey, releases }, 'b')
  const catalogReleases = Object.values(modelB.catalog.releases).flatMap(byVer => Object.values(byVer as Record<string, any>)).map((r: any) => ({
    ...r, artifact: `http://127.0.0.1:47831/client-artifacts/sha256/${r.sha256}`,
  }))
  const bootstrap = (modelB.catalog.bootstrap as Record<string, any>)[versionB]!.bom.bootstrap!
  const fresh = await createClientInstallPlan({
    environment: 'test', platform: 'linux-x64', version: versionB, bootstrap,
    releases: catalogReleases, runtimes: [],
    defaultComponentIds: environmentPolicy.defaultClientComponents,
    disabledComponentIds: environmentPolicy.disabledComponents,
  })
  assert.ok(fresh.artifacts.some(a => a.componentId === 'account-access' && a.version === versionB))
  assert.ok(fresh.artifacts.some(a => a.componentId === 'client-configuration' && a.version === versionB))
  assert.ok(!fresh.artifacts.some(a => a.componentId === 'upgrade-lab-probe'), 'synthetic fixture plugin is installed by lab bootstrap seed, not production environmentPlugins.defaults')
  assert.ok(!fresh.artifacts.some(a => a.componentId === 'upgrade-lab-disabled'))

  const reinstall = await createClientInstallPlan({
    environment: 'test', platform: 'linux-x64', version: versionB, bootstrap,
    releases: catalogReleases, runtimes: [],
    defaultComponentIds: environmentPolicy.defaultClientComponents,
    disabledComponentIds: environmentPolicy.disabledComponents,
    installed: artifactsByKey.a!.map(r => ({
      componentId: r.componentId, version: r.version,
      enabled: r.componentId !== 'upgrade-lab-disabled',
      hostApi: r.type === 'platform' ? undefined : r.hostApi,
      uiApi: r.uiApi, dependencies: r.dependencies ?? [],
    })),
  })
  assert.ok(reinstall.artifacts.some(a => a.componentId === 'account-access' && a.version === versionB))
  assert.ok(reinstall.artifacts.some(a => a.componentId === 'client-configuration' && a.version === versionB))
  assert.ok(reinstall.artifacts.some(a => a.componentId === 'upgrade-lab-probe' && a.version === versionB))
  assert.ok(reinstall.artifacts.some(a => a.componentId === 'skill-teams-collaboration' && a.version === versionB))
  assert.ok(!reinstall.artifacts.some(a => a.componentId === 'upgrade-lab-disabled'), 'disabled plugin must not be re-selected into reinstall plan')
  assert.ok(!reinstall.artifacts.some(a => a.componentId === 'owner-delivery-client'), 'retained non-catalog owner plugin stays in local inventory rather than overwritten')
})

caseTest('container upgrade lab awaits the new target instead of attributing an older failure to its repair', {
  category: 'harness', reason: 'A real ENOSPC experiment exposed a stale-target observation race: repair authorization precedes local receipt of its new target.',
}, async () => {
  const result = await python(`
import container_upgrade_lab as m
lab=object.__new__(m.Lab); lab.clients=[{'expected_target':'new'}]
observed=iter([{'target':{'id':'old'},'phase':'failed','error':'ENOSPC'},{'target':{'id':'new'},'phase':'prepared'}])
lab.current=lambda index: next(observed)
def wait(read,*args):
 assert read() is None,'old failed target must not terminate new preparation'
 return read()
lab.wait=wait
assert lab.prepared()['target']['id']=='new'
observed=iter([{'target':{'id':'old'},'phase':'applied'},{'target':{'id':'new'},'phase':'rolled-back'}])
assert lab.terminal()['phase']=='rolled-back'
print('exact target observation verified')
`)
  assert.match(result.stdout, /exact target observation verified/)
})

caseTest('container upgrade lab preparation refuses a workspace held by an active run', {
  category: 'harness', reason: 'Exercises the actual workspace lock across processes; preparation must not overwrite source or artifact inputs being consumed by a running experiment.',
  skip: process.platform !== 'linux' && 'requires Linux advisory workspace locks',
}, async () => {
  const result = await python(`
import tempfile,pathlib,subprocess,fcntl
import container_upgrade_lab as m
with tempfile.TemporaryDirectory() as root:
 lock=open(pathlib.Path(root)/'lab.lock','a+')
 fcntl.flock(lock.fileno(),fcntl.LOCK_SH|fcntl.LOCK_NB)
 child=subprocess.run([sys.executable,m.__file__,'prepare','--workspace',root],capture_output=True,text=True)
 assert child.returncode!=0
 assert 'workspace is in use' in child.stderr,child.stderr
 assert not (pathlib.Path(root)/'source').exists(),'blocked prepare must not change source'
 lock.close()
print('workspace exclusion verified')
`)
  assert.match(result.stdout, /workspace exclusion verified/)
})

caseTest('container upgrade lab gives each lane stable addresses and reserves local service ports', { category: 'harness', reason: 'A restarted client must retain its bootstrap/fault identity; loopback Control proxy sockets must not consume service ports as ephemeral source ports.' }, async () => {
  await python(`from container_upgrade_lab import client_address, available_subnet, EnvironmentFailure
networks=[{'IPAM':{'Config':None}}, {'IPAM':{'Config':[{'Subnet':'172.16.0.0/24'}]}}]
routes=[{'dst':'default'},{'dst':'172.16.1.0/24'}]
assert available_subnet(networks,routes)=='172.16.2.0/24'
try: available_subnet([], [{'dst':'172.16.0.0/12'}])
except EnvironmentFailure: pass
else: raise AssertionError('exhausted address space silently reused')
addresses=[client_address('172.20.0.0/16', lane, index) for lane in range(1,9) for index in range(4)]
assert len(set(addresses))==32
for subnet,lane,index in [('::/64',1,0),('172.20.0.0/16',9,0),('172.20.0.0/16',1,4)]:
 try: client_address(subnet,lane,index)
 except EnvironmentFailure: pass
 else: raise AssertionError('invalid network binding accepted')`)
  const controller = await readFile(new URL('../../../system/applications/deployment/container_upgrade_lab.py', import.meta.url), 'utf8')
  assert.match(controller, /--sysctl[^\n]+net\.ipv4\.ip_local_reserved_ports=46831,46832,46833,47831/)
})

caseTest('container upgrade lab confirms first-login member profile during account enrollment and rejects unconfirmed answers', {
  category: 'harness',
  reason: 'Exercises Lab.enroll_account directly so U01 browser reloads after hot upgrade are not blocked by the first-login profile confirmation gate, and confirmation failures fail explicitly.',
}, async () => {
  const result = await python(`
import container_upgrade_lab as m

def run_enroll(confirm_response):
  lab = object.__new__(m.Lab)
  lab.identity = 'teams-ul-abcdef123456'
  lab.seeded_accounts = {}
  lab.events = []
  calls = []
  envs = iter([
    {'ICODE_PENDING_NODE_ID': 'node-1'},
    {'ICODE_NODE_ID': 'node-1'},
  ])
  health_pids = iter([100, 200])
  lab.wait_business_ready = lambda index=0: None
  lab.refresh_local_credential = lambda index=0: next(envs)
  lab.save_client_config = lambda index=0: None
  lab.nodes = lambda: [{'id': 'node-1', 'clientUpdateProtocol': 1}]
  lab.wait = lambda check, desc, timeout=45: check() or (_ for _ in ()).throw(AssertionError(desc))
  lab.record = lambda event, **fields: lab.events.append((event, fields))
  def local(path, payload=None, index=0, timeout=20, daemon=False):
    calls.append((path, payload))
    if path == '/health':
      return {'status': 200, 'body': {'pid': next(health_pids), 'businessReady': True}}
    if path == '/api/bundles/account-access/call' and payload.get('action') == 'register':
      return {'status': 200, 'body': {'result': {'account': {'userId': 'user-1'}, 'device': {'bound': True, 'nodeId': 'node-1'}}}}
    if path == '/api/bundles/account-access/call' and payload.get('action') == 'profile-confirm':
      return confirm_response
    raise AssertionError(f'unexpected local call: {path} {payload}')
  lab.local = local
  lab.enroll_account(0)
  return lab, calls

lab, calls = run_enroll({'status': 200, 'body': {'result': {'displayName': 'lab_123456_1', 'confirmationRequired': False}}})
assert ('/api/bundles/account-access/call', {'action': 'profile-confirm', 'displayName': 'lab_123456_1'}) in calls, calls
assert lab.seeded_accounts[0]['username'] == 'lab_123456_1'
assert any(event == 'seed.account-bound' for event, _ in lab.events)

for bad in [
  {'status': 500, 'body': {'error': 'confirm failed'}},
  {'status': 200, 'body': {'result': {'displayName': 'lab_123456_1', 'confirmationRequired': True}}},
]:
  try:
    run_enroll(bad)
  except m.ProductFailure:
    pass
  else:
    raise AssertionError(f'unconfirmed profile silently passed: {bad}')
print('enroll_account profile-confirm verified')
`)
  assert.match(result.stdout, /enroll_account profile-confirm verified/)
})

caseTest('container upgrade lab resolves both full scenario IDs and unambiguous U01-U18 short codes while rejecting unknown or duplicate selections', {
  category: 'unit',
  reason: 'Pure argument-resolution check for container_upgrade_lab.select_scenarios without starting Docker containers.',
}, async () => {
  const result = await python(`
import container_upgrade_lab as m
from container_upgrade_scenarios import SCENARIOS

assert [s.id for s in m.select_scenarios('all', SCENARIOS)] == [s.id for s in SCENARIOS]
assert [s.id for s in m.select_scenarios('U01', SCENARIOS)] == ['U01-hot-upgrade-browser']
assert [s.id for s in m.select_scenarios('u01, U05', SCENARIOS)] == [
  'U01-hot-upgrade-browser',
  'U05-server-first-mixed-version-compat',
]
assert [s.id for s in m.select_scenarios('U01-hot-upgrade-browser,U12,U13,U14,U15,U16,U17,U18', SCENARIOS)] == [
  'U01-hot-upgrade-browser',
  'U12-install-sh-cover-legacy-and-repair-required',
  'U13-local-plugin-upgrade-and-hostapi-guard',
  'U14-terminal-failure-no-loop-self-retry-and-withdrawn-409',
  'U15-installed-only-delivers-new-default-plugin',
  'U16-genesis-schema-jump-and-cold-rollback',
  'U17-capability-gated-dual-repo-two-hop-client-upgrade',
  'U18-airgapped-dual-repo-bundle-upgrade',
]

for bad in ['', '   ', 'U99', 'U0', 'U01,', ',U01', 'U01,U01', 'U01,U01-hot-upgrade-browser', 'U01-hot-upgrade']:
  try:
    m.select_scenarios(bad, SCENARIOS)
  except ValueError:
    pass
  else:
    raise AssertionError(f'invalid case selection accepted: {bad!r}')
print('select_scenarios verified')
`)
  assert.match(result.stdout, /select_scenarios verified/)
})

caseTest('reversionPluginArtifact updates exported version in real minified client and service bundles and fails closed on mismatch', {
  category: 'harness',
  reason: 'Guards container upgrade lab artifact restamping against esbuild minification renaming local version variables and rejects bundles whose exported version cannot be rewritten.',
}, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'upgrade-lab-reversion-'))
  try {
    const accountClient = await packAccountAccess(declaredVersions.components['account-access'], join(workDir, 'account-access.json'))
    const clientConfig = await packClientConfiguration(declaredVersions.components['client-configuration'], join(workDir, 'client-configuration.json'))
    const accountServer = await packAccountService(declaredVersions.components['account-access-server'], join(workDir, 'account-access-server.json'))

    const restampedClient = reversionPluginArtifact(accountClient, labVersions.a)
    const restampedConfig = reversionPluginArtifact(clientConfig, labVersions.a)
    const restampedServer = reversionPluginArtifact(accountServer, '4.0.99')

    assert.equal(restampedClient.manifest.version, labVersions.a)
    assert.equal(restampedConfig.manifest.version, labVersions.a)
    assert.equal(restampedServer.version, '4.0.99')

    const verifyExportedVersion = async (label: string, code: string, expected: string) => {
      const file = join(workDir, `${label}.mjs`)
      await writeFile(file, code, 'utf8')
      const { stdout } = await exec(process.execPath, [
        '--input-type=module',
        '-e',
        `import { version } from ${JSON.stringify(pathToFileURL(file).href)}; process.stdout.write(JSON.stringify(version));`,
      ])
      assert.equal(JSON.parse(stdout), expected, `${label} exported version must match manifest`)
    }

    await verifyExportedVersion('account-access-business', restampedClient.files[restampedClient.manifest.business]!, labVersions.a)
    await verifyExportedVersion('account-access-ui', restampedClient.files[restampedClient.manifest.ui!]!, labVersions.a)
    await verifyExportedVersion('client-configuration-business', restampedConfig.files[restampedConfig.manifest.business]!, labVersions.a)
    await verifyExportedVersion('client-configuration-ui', restampedConfig.files[restampedConfig.manifest.ui!]!, labVersions.a)
    await verifyExportedVersion('account-access-server', restampedServer.files[restampedServer.entry]!, '4.0.99')

    assert.throws(
      () => reversionPluginArtifact({
        manifest: { id: 'broken-plugin', version: '1.0.0', business: 'business.js', ui: 'ui.js' },
        files: {
          'business.js': 'var a="1.0.0";export{a as version};',
          'ui.js': 'export const version = "9.9.9";',
        },
      }, '1.20.0'),
      /failed to locate exported version/,
    )
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
})

caseTest('container upgrade lab builds only pinned historical client platform artifacts without unrelated server plugins', {
  category: 'harness',
  reason: 'Verifies build_historical_client_platform builds the real pinned historical client platform and bootstrap app with its own locked dependencies, independently of the current install.',
  skip: process.platform !== 'linux' && 'Linux container upgrade lab builds the pinned historical client platform',
  timeout: 120000,
}, async () => {
  const result = await python(`
import json, pathlib, subprocess, tempfile
import container_upgrade_lab as m

with tempfile.TemporaryDirectory() as root:
  ws = pathlib.Path(root)
  historical = m.build_historical_client_platform(ws)
  modules = historical / 'node_modules'
  assert modules.is_dir() and not modules.is_symlink()
  for name in ('package.json', 'package-lock.json'):
    assert (historical / name).read_bytes() == subprocess.check_output(['git', 'show', f'{m.HISTORICAL_REF}:{name}'])
  locked = json.loads((historical / 'package-lock.json').read_bytes())['packages']
  for package in ('tar', 'pacote', 'tsx'):
    assert json.loads((modules / package / 'package.json').read_bytes())['version'] == locked['node_modules/' + package]['version']
  plan = json.loads((ws / 'historical-client-plan.json').read_text())
  assert [item['componentId'] for item in plan['new']] == [*m.HISTORICAL_CLIENT_PLATFORM_COMPONENTS, 'platform']
  assert plan['reuse'] == []
  bom = json.loads((historical / 'dist/platform/bom.json').read_text())
  assert [item['componentId'] for item in bom['components']] == list(m.HISTORICAL_CLIENT_PLATFORM_COMPONENTS)
  for cid in m.HISTORICAL_CLIENT_PLATFORM_COMPONENTS:
    artifact = json.loads((historical / 'dist/components' / cid / 'artifact.json').read_text())
    assert artifact['componentId'] == cid and artifact['files']
  assert not (historical / 'dist/server-plugins').exists()
  assert not (historical / 'dist/plugins').exists()

  # Prove the pinned historical bootstrap assembler accepts the scoped build output.
  assembler = (historical / 'engineering/release/assemble-bootstrap.ts').resolve().as_uri()
  app_dir = ws / 'assembled-legacy-app'
  assembled = subprocess.run(
    ['node', '--import', 'tsx', '--input-type=module', '-e',
     f'const {{assembleBootstrapApp}}=await import({json.dumps(assembler)});'
     f'const out=await assembleBootstrapApp({json.dumps(str(historical / "dist"))},{json.dumps(str(app_dir))},"2.0.0");'
     f'console.log(JSON.stringify(out));'],
    cwd=historical, capture_output=True, text=True, check=True, timeout=30,
  )
  summary = json.loads(assembled.stdout.strip().splitlines()[-1])
  assert summary['version'] == '2.0.0' and len(summary['files']) > 0

  # Second call on the same workspace must reuse the complete cached historical build.
  orig_run = subprocess.run
  def fail_on_rebuild(*args, **kwargs):
    raise AssertionError('unexpected historical rebuild when expected artifacts already exist')
  subprocess.run = fail_on_rebuild
  try:
    assert m.build_historical_client_platform(ws) == historical
  finally:
    subprocess.run = orig_run

print('historical client platform scoped build verified')
`, 90_000)
  assert.match(result.stdout, /historical client platform scoped build verified/)
})

caseTest('client-upgrade system test dynamically tracks every scenario declared in container_upgrade_scenarios', {
  category: 'harness',
  reason: 'Prevents the Docker delivery acceptance entrypoint from hardcoding a stale scenario count that fails when new Uxx scenarios are added.',
}, async () => {
  const clientUpgradeSource = await readFile(new URL('../../../system/applications/deployment/client-upgrade.test.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(clientUpgradeSource, /assert\.equal\(report\.results\.length,\s*\d+\)/)
  assert.match(clientUpgradeSource, /container_upgrade_scenarios/)
  const result = await python(`
import json
import container_upgrade_scenarios as s
from container_upgrade_lab import select_scenarios
assert select_scenarios('all', s.SCENARIOS) == list(s.SCENARIOS)
print(json.dumps([item.id for item in s.SCENARIOS]))
`)
  const { stdout } = await exec('python3', [join(directory, 'container_upgrade_lab.py'), 'list'], { timeout: 20_000 })
  const listed = JSON.parse(stdout) as Array<{ id: string }>
  assert.deepEqual(listed.map(item => item.id), JSON.parse(result.stdout))
})

caseTest('container upgrade lab list command and AIRGAP_AUDIT_CHECKS expose complete authoritative blueprint metadata', {
  category: 'unit',
  reason: 'Verifies container_upgrade_lab.py list emits structured scenario metadata (including client count, domains, flowRefs, actors, steps) and AIRGAP_AUDIT_CHECKS exposes single-source P1-P7 definitions.',
}, async () => {
  const { stdout } = await exec('python3', [join(directory, 'container_upgrade_lab.py'), 'list'], { timeout: 20_000 })
  const listed = JSON.parse(stdout) as Array<{
    id: string
    group: number
    name: string
    clients: number
    baseline: boolean
    exclusiveServer: boolean
    summary: string
    domainKey: string
    relatedDomainKeys: string[]
    flowRefs: Array<{ flowKey: string; stepKey: string }>
    actors: string[]
    steps: string[]
  }>
  assert.deepEqual(listed.slice(0, 18).map(item => item.id.split('-')[0]),
    Array.from({ length: 18 }, (_, index) => 'U' + String(index + 1).padStart(2, '0')))
  const validDomains = new Set([
    'plat-client',
    'mod-framework-client',
    'plat-service',
    'plat-control',
    'ops-deployment-devices',
    'mod-ops-deployment',
    'eng-release',
    'plat-framework-shared',
    'plat-observability',
  ])
  const flowStepDomains: Record<string, Record<string, string[]>> = {
    'product-release-delivery': {
      'package-prepare': ['eng-release', 'plat-framework-shared', 'eng-testing'],
      'publish-sign': ['eng-release', 'plat-control'],
      'install-deploy': ['ops-deployment-devices', 'mod-ops-deployment', 'plat-client', 'plat-service'],
      'server-upgrade': ['plat-service', 'ops-deployment-devices', 'mod-ops-deployment', 'plat-control'],
      'client-rollout': ['plat-control', 'plat-client', 'mod-framework-client', 'ops-deployment-devices'],
      'plugin-compat': ['plat-client', 'plat-service', 'plat-framework-shared', 'eng-release'],
      'recovery-rollback': ['plat-control', 'plat-client', 'plat-service', 'ops-deployment-devices', 'plat-observability'],
      'post-delivery-verify': ['mod-project-testing', 'eng-testing', 'area-collaboration', 'plat-observability'],
    },
    'enterprise-airgap-delivery': {
      'airgap-isolation': ['ops-deployment-devices', 'mod-ops-deployment', 'plat-observability'],
      'dual-repo-bundle': ['eng-release', 'ops-deployment-devices', 'mod-ops-deployment', 'plat-control'],
      'offline-bootstrap': ['ops-deployment-devices', 'mod-ops-deployment', 'plat-service', 'plat-client'],
      'offline-upgrade-plugins': ['plat-client', 'plat-service', 'plat-framework-shared', 'eng-release', 'ops-deployment-devices'],
    },
  }
  const verifyDomainsAndFlows = (label: string, domainKey: string, related: readonly string[], flowRefs: ReadonlyArray<{ flowKey: string; stepKey: string }>) => {
    assert.ok(validDomains.has(domainKey), `${label} unknown domainKey: ${domainKey}`)
    assert.equal(new Set(related).size, related.length, `${label} duplicate relatedDomainKeys`)
    assert.equal(related.includes(domainKey), false, `${label} relatedDomainKeys repeats domainKey`)
    for (const rel of related) assert.ok(validDomains.has(rel), `${label} unknown related domain: ${rel}`)
    const owned = new Set([domainKey, ...related])
    assert.ok(flowRefs.length > 0, `${label} requires flowRefs`)
    for (const ref of flowRefs) {
      const allowed = flowStepDomains[ref.flowKey]?.[ref.stepKey]
      assert.ok(allowed, `${label} unknown flowRef: ${ref.flowKey}/${ref.stepKey}`)
      assert.ok(allowed.some(d => owned.has(d)), `${label} domains do not intersect ${ref.flowKey}/${ref.stepKey}`)
    }
  }
  for (const item of listed) {
    assert.ok(item.summary.trim().length > 0, `${item.id} missing summary`)
    assert.ok(item.actors.length > 0, `${item.id} missing actors`)
    assert.ok(item.steps.length > 0, `${item.id} missing steps`)
    assert.equal(Number.isSafeInteger(item.clients) && item.clients >= 0, true, `${item.id} invalid clients`)
    verifyDomainsAndFlows(item.id, item.domainKey, item.relatedDomainKeys, item.flowRefs)
  }
  const u17 = listed.find(item => item.id.startsWith('U17-'))!
  assert.ok(u17.flowRefs.some(ref => ref.flowKey === 'product-release-delivery' && ref.stepKey === 'client-rollout'))
  const u18 = listed.find(item => item.id.startsWith('U18-'))!
  assert.equal(u18.clients, 0)
  assert.ok(u18.flowRefs.some(ref => ref.flowKey === 'enterprise-airgap-delivery' && ref.stepKey === 'dual-repo-bundle'))

  assert.deepEqual(AIRGAP_AUDIT_CHECKS.map(check => check.id), ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'])
  for (const check of AIRGAP_AUDIT_CHECKS) {
    assert.ok(check.contract.trim().length > 0)
    assert.ok(check.title.trim().length > 0)
    assert.ok(check.summary.trim().length > 0)
    verifyDomainsAndFlows(check.id, check.domainKey, check.relatedDomainKeys, check.flowRefs)
  }
})
