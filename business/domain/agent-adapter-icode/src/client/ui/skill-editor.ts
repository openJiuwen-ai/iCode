// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { bindMarkdownCopy } from '@icode-teams/plugin-sdk/ui'
import { ui } from '@icode-teams/plugin-sdk/ui'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { skillScopeSummary, type ChrysSkillScope } from '@icode-teams/internal-agent-domain/chrys-skill-scope'

export interface SkillDetailOptions {
  readOnly?: boolean
  embedded?: boolean
  content: () => string
  editing?: boolean
  scope?: ChrysSkillScope
  edit: () => void
  openDirectory?: () => void
  roleConfiguration: (key: string) => void
  signal: AbortSignal
}

export function renderSkillMarkdown(target: HTMLElement, markdown: string) {
  bindMarkdownCopy(target, markdown)
  const doc = target.ownerDocument
  target.replaceChildren()
  let code: HTMLElement | undefined
  let list: HTMLElement | undefined
  const inline = (parent: HTMLElement, value: string) => {
    const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^\s)]+\))/g
    let cursor = 0
    for (const match of value.matchAll(pattern)) {
      parent.append(doc.createTextNode(value.slice(cursor, match.index)))
      const token = match[0]
      if (token.startsWith('`')) { const element = doc.createElement('code'); element.textContent = token.slice(1, -1); parent.append(element) }
      else if (token.startsWith('**')) { const element = doc.createElement('strong'); element.textContent = token.slice(2, -2); parent.append(element) }
      else {
        const parts = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!
        let url: URL | undefined
        if (URL.canParse(parts[2])) { const candidate = new URL(parts[2]); if (['http:', 'https:'].includes(candidate.protocol) && !candidate.username && !candidate.password) url = candidate }
        if (url) { const element = doc.createElement('a'); element.textContent = parts[1]; element.href = url.href; element.target = '_blank'; element.rel = 'noopener noreferrer'; parent.append(element) }
        else parent.append(doc.createTextNode(token))
      }
      cursor = match.index! + token.length
    }
    parent.append(doc.createTextNode(value.slice(cursor)))
  }
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { list = undefined; if (code) code = undefined; else { const pre = doc.createElement('pre'); code = doc.createElement('code'); pre.append(code); target.append(pre) } continue }
    if (code) { code.append(doc.createTextNode(`${line}\n`)); continue }
    if (!line.trim()) { list = undefined; continue }
    const heading = line.match(/^(#{1,6})\s+(.+)$/)
    const bullet = line.match(/^\s*(?:([-*+])|\d+\.)\s+(.+)$/)
    if (bullet) { const tag = bullet[1] ? 'UL' : 'OL'; if (!list || list.tagName !== tag) { list = doc.createElement(tag.toLowerCase()); target.append(list) } const item = doc.createElement('li'); inline(item, bullet[2]); list.append(item); continue }
    list = undefined
    const quote = line.match(/^>\s?(.*)$/)
    const element = doc.createElement(heading ? `h${Math.min(heading[1].length + 1, 6)}` : quote ? 'blockquote' : 'p')
    inline(element, heading ? heading[2] : quote ? quote[1] : line)
    target.append(element)
  }
}

export function mountSkillDetails(container: HTMLElement, options: SkillDetailOptions) {
  const doc = container.ownerDocument
  container.dataset.skillDetails = ''
  container.replaceChildren()
  const style = doc.createElement('style')
  style.textContent = `[data-skill-details]{display:block!important}[data-skill-description]{color:var(--ui-color-muted);margin:0 0 var(--ui-space-3)!important}[data-skill-summary],[data-skill-location]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding:calc(var(--ui-space-1) / 2) 0;border-bottom:1px solid var(--ui-color-divider)}[data-skill-path]{font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;flex:1;min-width:0;overflow-wrap:anywhere;color:var(--ui-color-muted)}[data-skill-details] button{flex-shrink:0}[data-skill-range]>summary{cursor:pointer;color:var(--ui-color-primary);list-style:none}[data-skill-range]{margin:var(--ui-space-1) 0}[data-skill-range][open]{padding:var(--ui-space-2);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius)}[data-skill-range] dl{display:grid;grid-template-columns:120px minmax(0,1fr);gap:calc(var(--ui-space-1) / 2) var(--ui-space-2);font-size:var(--ui-font-size-note);margin:calc(var(--ui-space-1) / 2) 0;padding:0;background:transparent}[data-skill-range] dt{color:var(--ui-color-muted)}[data-skill-details] [data-skill-range] dl dd{margin:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;overflow-wrap:anywhere}[data-skill-body]{padding:var(--ui-space-3) 0;line-height:1.7;overflow-wrap:anywhere}[data-skill-body] h2,[data-skill-body] h3,[data-skill-body] h4{margin:var(--ui-space-3) 0 var(--ui-space-2)}[data-skill-body] p{margin:var(--ui-space-2) 0!important}[data-skill-body] pre,[data-skill-asset-content]{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--ui-color-surface-sunken);padding:var(--ui-space-2);border-radius:var(--ui-radius);max-height:400px;overflow:auto}[data-skill-body] blockquote{border-left:2px solid var(--ui-color-border);margin-left:0;padding-left:var(--ui-space-2);color:var(--ui-color-muted)}[data-skill-fold]{border-top:1px solid var(--ui-color-divider);padding:var(--ui-space-2) 0}[data-skill-fold]>summary{cursor:pointer}[data-skill-assets]{display:grid;gap:var(--ui-space-1);margin-top:var(--ui-space-2)}[data-skill-assets] button{justify-content:flex-start;min-width:0;text-align:left;white-space:normal;overflow-wrap:anywhere}[data-skill-extra] pre{white-space:pre-wrap;overflow-wrap:anywhere}[data-skill-role]{padding:var(--ui-space-1) 0;border-top:1px solid var(--ui-color-divider)}[data-skill-role] p{font-size:var(--ui-font-size-note);color:var(--ui-color-muted);margin:calc(var(--ui-space-1) / 2) 0!important}[data-skill-role-paths]{font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;margin:calc(var(--ui-space-1) / 2) 0}`
  container.append(style)
  const originalContent = options.content()
  const text = skillFrontmatter(originalContent)
  const nativeMetadata = options.scope?.nativeMetadata
  const button = (name: string, action: () => void) => { const element = doc.createElement('button'); element.type = 'button'; element.className = ui.button; element.textContent = name; element.addEventListener('click', action, { signal: options.signal }); return element }
  style.textContent += '[data-skill-heading]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);margin-bottom:var(--ui-space-2)}[data-skill-heading] h4{font-size:var(--ui-font-size-h3);overflow-wrap:anywhere}[data-skill-details] [hidden]{display:none!important}'
  const header = doc.createElement('header'); header.dataset.skillHeading = ''; const title = doc.createElement('h4'); title.textContent = nativeMetadata?.name ?? text.name ?? 'SKILL.md'; header.append(title); if (!options.readOnly) header.append(button(options.editing ? '返回预览' : '编辑', options.edit)); if(!options.embedded)container.append(header)
  const description = doc.createElement('p'); description.dataset.skillDescription = ''; description.textContent = nativeMetadata?.description ?? text.error ?? text.description ?? '未提供描述'
  const summary = doc.createElement('div'); summary.dataset.skillSummary = ''; const label = doc.createElement('span'); label.textContent = skillScopeSummary(options.scope); summary.append(label)
  const range = doc.createElement('details'); range.dataset.skillRange = ''; range.hidden = true; const rangeTitle = doc.createElement('summary'); rangeTitle.textContent = '配置中的范围规则'; rangeTitle.hidden = true; range.append(rangeTitle)
  const scopeToggle = button('扫描规则 ›', () => { range.open = !range.open; range.hidden = !range.open; scopeToggle.setAttribute('aria-expanded', String(range.open)); scopeToggle.textContent = range.open ? '收起扫描规则' : '扫描规则 ›' }); scopeToggle.setAttribute('aria-expanded', 'false'); summary.append(scopeToggle); container.append(summary)
  const location = doc.createElement('div'); location.dataset.skillLocation = ''; const path = doc.createElement('span'); path.dataset.skillPath = ''; path.textContent = options.scope?.installationPath ?? '保存后生成 SKILL.md'; location.append(path)
  if (options.openDirectory && options.scope) location.append(button('打开目录', options.openDirectory))
  container.append(location)
  const rolesTitle=doc.createElement('h4');rolesTitle.textContent='作用范围';
  const scopeInfo=doc.createElement('span');scopeInfo.setAttribute('role','img');scopeInfo.setAttribute('aria-label','作用范围说明');scopeInfo.textContent=' ⓘ';scopeInfo.title='配置声明与原生发现分别展示；本轮是否调用尚未核验。';scopeInfo.style.cssText='font-size:12px;font-weight:400;color:var(--ui-color-muted);cursor:help';rolesTitle.append(scopeInfo);container.append(rolesTitle)
  const disabledSharedRoles = options.scope?.scope === 'shared' ? options.scope.roles.filter(role => !role.sharedUser && role.discovery !== 'selected') : []
  if (disabledSharedRoles.length) {
    const warning = doc.createElement('p')
    warning.className = ui.note
    warning.dataset.sharedSkillWarning = ''
    warning.style.color = 'var(--ui-color-warning)'
    warning.textContent = `角色 ${disabledSharedRoles.map(role => role.name).join('、')} 已关闭“加载用户共享 Skill”（auto_load_user_agents_skills），不会通过该自动来源发现此 Skill；显式路径以原生发现结果为准。`
    container.append(warning)
  }
  const table=doc.createElement('table');table.dataset.skillRoleTable='';table.setAttribute('aria-label','各角色的范围配置');const head=doc.createElement('thead'),headRow=doc.createElement('tr');for(const label of ['角色','发现配置','']){const cell=doc.createElement('th');cell.textContent=label;headRow.append(cell)}head.append(headRow);table.append(head);const rows=doc.createElement('tbody')
  for(const role of options.scope?.roles??[]){const row=doc.createElement('tr');const name=doc.createElement('td');name.textContent=role.name;const state=doc.createElement('td');const allowed=options.scope?.scope==='shared'?role.sharedUser:options.scope?.scope==='project'?role.project&&options.scope.projectEnabled!==false:true;state.textContent=role.discovery?({selected:'原生已发现',shadowed:'被同名 Skill 覆盖',absent:'原生未发现',unavailable:'原生发现未完成'}[role.discovery]):!allowed?'未开启':options.scope?.scope==='project'&&options.scope.projectEnabled===undefined?'项目开关待核验':options.scope?.scope==='role'?'原生发现待核验':'配置包含此目录';if(role.selectedSource)state.title=role.selectedSource+(role.observedAt?' · '+role.observedAt:'');const action=doc.createElement('td');action.append(button(`配置 ${role.name}`,()=>options.roleConfiguration(role.key)));row.append(name,state,action);rows.append(row)}table.append(rows);container.append(table)
  if(!options.scope?.roles.length){const empty=doc.createElement('p');empty.className=ui.note;empty.textContent=options.scope?'暂无角色范围配置':'保存后读取角色范围配置';container.append(empty)}
  style.textContent+='[data-skill-role-table]{width:100%;border-collapse:collapse;margin:var(--ui-space-2) 0}[data-skill-role-table] th,[data-skill-role-table] td{text-align:left;padding:var(--ui-space-1) var(--ui-space-2);border-bottom:1px solid var(--ui-color-divider)}[data-skill-role-table] th{color:var(--ui-color-muted)}[data-skill-role-table] td:last-child{text-align:right}'
  const rangeHead = doc.createElement('div')
  rangeHead.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:var(--ui-space-1)'
  const rangeLabel = doc.createElement('strong')
  rangeLabel.textContent = '各角色扫描路径'
  rangeLabel.style.fontSize = 'var(--ui-font-size-note)'
  const scanOrderTip = doc.createElement('span')
  scanOrderTip.setAttribute('role', 'img')
  scanOrderTip.setAttribute('aria-label', '扫描顺序与优先级规则')
  scanOrderTip.textContent = 'ⓘ'
  scanOrderTip.title = [
    '扫描顺序：角色路径 → 当前实例用户 Skill 目录 → ~/.agents/skills（按角色开关）→ 工作目录/.agents/skills（按角色开关）。',
    '同名文件采用首先发现的一份；文件 Skill 优先于同名内联定义。',
    ...(options.scope ? [`当前清单：${options.scope.inventorySource}；扫描开关与路径来自配置，原生发现结果见上方作用范围。`] : ['扫描开关与路径来自配置，原生发现结果见上方作用范围。']),
  ].join('\n')
  scanOrderTip.style.cssText = 'font-size:13px;color:var(--ui-color-muted);cursor:help'
  rangeHead.append(rangeLabel, scanOrderTip)
  range.append(rangeHead)
  if (options.scope) {
    for (const role of options.scope.roles) {
      const section = doc.createElement('section'); section.dataset.skillRole = '';
      const roleRow = doc.createElement('div')
      roleRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);flex-wrap:wrap'
      const roleMeta = doc.createElement('div')
      roleMeta.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0'
      const roleName = doc.createElement('strong')
      roleName.textContent = role.name
      roleName.style.fontSize = 'var(--ui-font-size-note)'
      const scopeBadges = [role.sharedUser ? '~/.agents/skills' : '', role.project ? '工作目录/.agents/skills' : ''].filter(Boolean)
      const pathsSummary = doc.createElement('span')
      pathsSummary.dataset.skillRolePaths = ''
      pathsSummary.textContent = role.paths.length ? role.paths.join(' · ') : '未配置额外角色路径'
      pathsSummary.style.margin = '0'
      pathsSummary.style.color = 'var(--ui-color-muted)'
      if (scopeBadges.length) pathsSummary.title = `额外启用来源：${scopeBadges.join('、')}`
      roleMeta.append(roleName, pathsSummary)
      roleRow.append(roleMeta, button(`${role.name} · 编辑范围配置`, () => options.roleConfiguration(role.key)))
      section.append(roleRow)
      if (role.inlineNames.length) { const inline = doc.createElement('p'); inline.textContent = `内联定义：${role.inlineNames.join('、')}`; section.append(inline) }
      range.append(section)
    }
  }
  container.append(range)
  const purpose=doc.createElement('details');purpose.dataset.skillFold='';const purposeTitle=doc.createElement('summary');purposeTitle.textContent='用途说明';purpose.append(purposeTitle,description);container.append(purpose);if(text.error&&!nativeMetadata)purpose.open=true
  const contentFold=doc.createElement('details');contentFold.dataset.skillFold='';contentFold.dataset.skillContentFold='';const contentTitle=doc.createElement('summary');contentTitle.textContent='查看内容';contentFold.append(contentTitle)
  const body = doc.createElement('article'); body.dataset.skillBody = ''; body.setAttribute('aria-label', 'SKILL.md 内容预览'); renderSkillMarkdown(body, text.body);contentFold.append(body);container.append(contentFold)
  const assets = doc.createElement('details'); assets.dataset.skillFold = ''; const assetSummary = doc.createElement('summary'); assetSummary.textContent = `附带文件 · ${options.scope?.attachments.length ?? 0} 个`; assets.append(assetSummary)
  const assetList = doc.createElement('div'); assetList.dataset.skillAssets = ''; const preview = doc.createElement('pre'); preview.dataset.skillAssetContent = ''; preview.hidden = true
  for (const file of options.scope?.attachments ?? []) assetList.append(button(file.path, () => { preview.hidden = false; preview.textContent = file.content ?? file.note ?? '此文件不支持文本预览' }))
  assets.append(assetList, preview); container.append(assets)
  const extra = doc.createElement('details'); extra.dataset.skillFold = ''; extra.dataset.skillExtra = ''; const extraTitle = doc.createElement('summary'); extraTitle.textContent = '其他配置'; extra.append(extraTitle)
  const native = doc.createElement('pre'); native.textContent = Object.keys(text.extra).length ? JSON.stringify(text.extra, null, 2) : '此 SKILL.md 没有额外元数据。'; extra.append(native); if (!options.readOnly) extra.append(button('编辑完整 SKILL.md', options.edit))
  const help = doc.createElement('p'); help.className = ui.note; help.textContent = '脚本超时、扩展名、自动扫描与内联 Skill 属于角色配置。选择角色后可编辑完整原生配置。'; extra.append(help)
  for (const role of options.scope?.roles ?? []) { const row = doc.createElement('p'); row.className = ui.note; row.textContent = `${role.name}：超时 ${role.scriptTimeout} 秒 · 脚本扩展名 ${role.scriptExtensions.join('、')}`; extra.append(row, button(`配置 ${role.name}`, () => options.roleConfiguration(role.key))) }
  container.append(extra)
  if (options.editing) { contentFold.hidden = true; assets.hidden = true; extra.hidden = true }
  return { update() { const latest = skillFrontmatter(options.content()); description.textContent = (options.content()===originalContent?nativeMetadata?.description:undefined) ?? latest.error ?? latest.description ?? '未提供描述'; renderSkillMarkdown(body, latest.body) } }
}
