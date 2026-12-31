# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import json
import os
from pathlib import Path
import platform
import re
import subprocess


def qualified_runner_proxy():
    if platform.system() == 'Windows':
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SYSTEM\CurrentControlSet\Control\Session Manager\Environment') as key:
            proxy = winreg.QueryValueEx(key, 'HTTP_PROXY')[0]
    elif platform.system() == 'Linux':
        config = json.loads(Path('/etc/icode-runner/config.json').read_text(encoding='utf-8'))
        proxy = config['proxies']['default']['httpProxy']
        if proxy != config['proxies']['default']['httpsProxy']:
            raise ValueError('inconsistent runner proxy settings')
    else:
        raise ValueError('unsupported self-hosted runner platform')
    if not isinstance(proxy, str) or not re.fullmatch(r'https?://[A-Za-z0-9.-]+:[0-9]{1,5}', proxy):
        raise ValueError('invalid runner proxy setting')
    return proxy


def validate_docker_identity(docker):
    strings = {'version', 'cliVersion', 'driver', 'imageStore', 'endpoint', 'os', 'architecture'}
    if (not isinstance(docker, dict) or not strings | {'rootless'} <= docker.keys()
            or any(not isinstance(docker[key], str) or not docker[key].strip() for key in strings)
            or type(docker['rootless']) is not bool
            or docker['imageStore'] not in ('classic', 'containerd')
            or docker['os'] != 'linux' or docker['architecture'] != 'x86_64'):
        raise ValueError('Self-hosted Linux has no complete observed Docker identity')
    return docker


def require_docker_version(docker, expected):
    validate_docker_identity(docker)
    if any(docker[key].partition('+')[0] != expected for key in ('version', 'cliVersion')):
        raise ValueError(f'Linux CI requires Docker client and daemon {expected}')


def docker_environment():
    def read(*arguments):
        return json.loads(subprocess.check_output(['docker', *arguments], text=True, timeout=30))
    version = read('version', '--format', '{{json .}}')
    info = read('info', '--format', '{{json .}}')
    endpoint = read('context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}')
    status = info['DriverStatus']
    if (not isinstance(status, list) or any(not isinstance(row, list) or len(row) != 2 for row in status)
            or len({row[0] for row in status}) != len(status)):
        raise ValueError('Docker driver status is malformed')
    driver_type = dict(status).get('driver-type')
    if driver_type == 'io.containerd.snapshotter.v1':
        store = 'containerd'
    elif driver_type is None and info['Driver'] == 'overlay2':
        store = 'classic'
    else:
        raise ValueError('Docker image store is not an explicitly identified mode')
    if not os.getenv('DOCKER_CONTEXT') and os.getenv('DOCKER_HOST'):
        endpoint = os.environ['DOCKER_HOST']
    observed = {'version': version['Server']['Version'], 'cliVersion': version['Client']['Version'],
                'driver': info['Driver'], 'imageStore': store,
                'rootless': 'name=rootless' in info['SecurityOptions'], 'endpoint': endpoint,
                'os': info['OSType'], 'architecture': info['Architecture']}
    validate_docker_identity(observed)
    if observed['version'] != info['ServerVersion']:
        raise ValueError('Docker daemon observations are inconsistent')
    return observed


def runtime_environment():
    operating_system = platform.system()
    linux = None
    if operating_system == 'Linux':
        release = platform.freedesktop_os_release()
        libc = platform.libc_ver()
        if not release.get('ID') or not release.get('VERSION_ID') or not all(libc):
            raise ValueError('Linux distribution/libc identity is unavailable')
        linux = {'id': release['ID'], 'version': release['VERSION_ID'], 'libc': list(libc)}
    node = subprocess.check_output(['node', '--version'], text=True, timeout=30).strip()
    if not re.fullmatch(r'v\d+\.\d+\.\d+', node):
        raise ValueError('Node runtime identity is malformed')
    marker = os.getenv('ICODE_RUNNER_ENVIRONMENT')
    result = {'node': node, 'python': platform.python_version(), 'os': operating_system,
            'system': platform.platform(), 'machine': platform.machine(), 'linux': linux,
            'imageOS': os.getenv('ImageOS'), 'imageVersion': os.getenv('ImageVersion'),
            'selfHostedEnvironment': marker,
            'docker': docker_environment() if operating_system == 'Linux' and marker else None}
    if operating_system == 'Windows':
        result['windowsNativeEnvironment'] = os.getenv('ICODE_WINDOWS_NATIVE_ENVIRONMENT')
    return result


def environment_identity(environment):
    required = {'node', 'python', 'os', 'system', 'machine', 'linux', 'imageOS', 'imageVersion',
                'selfHostedEnvironment', 'docker'}
    if not isinstance(environment, dict) or not required <= environment.keys():
        raise ValueError('CI environment has missing semantic identity fields')
    identity = dict(environment)
    if (identity['os'] not in ('Linux', 'Windows', 'Darwin')
            or any(not isinstance(identity[key], str) or not identity[key] for key in ('node', 'python', 'system', 'machine'))):
        raise ValueError('CI environment has malformed runtime identity')
    if identity['os'] == 'Linux':
        linux = identity['linux']
        if (not isinstance(linux, dict) or set(linux) != {'id', 'version', 'libc'}
                or not isinstance(linux['id'], str) or not linux['id']
                or not isinstance(linux['version'], str) or not linux['version']
                or not isinstance(linux['libc'], list) or len(linux['libc']) != 2
                or any(not isinstance(value, str) or not value for value in linux['libc'])):
            raise ValueError('Linux semantic OS identity is malformed')
        del identity['system']
        if identity['selfHostedEnvironment']:
            validate_docker_identity(identity['docker'])
    return identity


def environments_equal(before, after):
    return environment_identity(before) == environment_identity(after)


def unit_environment_identity(unit, environment):
    required = unit.get('conditions', {}).get('dockerRequired')
    if type(required) is not bool or (required and unit['platform'] != 'linux'):
        raise ValueError('Unit has no valid frozen Docker resource requirement')
    identity = environment_identity(environment)
    if not required:
        del identity['docker']
    return identity


def unit_environments_equal(unit, before, after):
    return unit_environment_identity(unit, before) == unit_environment_identity(unit, after)
