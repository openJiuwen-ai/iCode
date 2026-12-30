#!/usr/bin/env python3
# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import argparse
import base64
import hashlib
import io
import json
import tarfile
import urllib.request
from urllib.parse import quote, urlsplit


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        raise ValueError('registry acceptance does not allow source redirects')


def accept(url, name):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    base = url.rstrip('/')
    origin = urlsplit(base)
    if origin.scheme not in ('http', 'https') or origin.username or origin.password or origin.query or origin.fragment:
        raise ValueError('invalid registry URL')
    with opener.open(base + '/' + quote(name, safe='@'), timeout=30) as response:
        metadata = json.load(response)
    for version in ('1.0.0', '1.1.0'):
        release = metadata['versions'][version]
        tarball = release['dist']['tarball']
        source = urlsplit(tarball)
        if source.scheme != origin.scheme or source.netloc != origin.netloc or not source.path.startswith(origin.path + '/') or source.query or source.fragment:
            raise ValueError('tarball does not belong to explicit registry')
        with opener.open(tarball, timeout=30) as response:
            payload = response.read()
        integrity = 'sha512-' + base64.b64encode(hashlib.sha512(payload).digest()).decode()
        if release['dist']['integrity'] != integrity:
            raise ValueError('tarball integrity mismatch')
        with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as archive:
            skill = archive.extractfile('package/SKILL.md').read()
        if skill != f'# Probe {version}\n'.encode():
            raise ValueError('unexpected package content')
        print(version, hashlib.sha256(payload).hexdigest(), hashlib.sha256(skill).hexdigest(), tarball)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--url', required=True)
    parser.add_argument('--name', default='@icode-verdaccio-acceptance/skill-probe')
    args = parser.parse_args()
    accept(args.url, args.name)
