// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface PreviewRepository {
  value: string;
  label: string;
  url: string;
  host: string;
  provider: string;
}

export function repositoryAddress(value: string): { repository: PreviewRepository; error?: never } | { repository?: never; error: string } {
  const text = value.trim();
  if (!text) return { error: '请填写仓库地址。' };
  const scp = /^git@([^\s/:]+):([^\s]+)$/.exec(text);
  let parsed: URL;
  try { parsed = new URL(scp ? `https://${scp[1]}/${scp[2]}` : text); }
  catch { return { error: '请输入完整的 HTTPS 或 SSH 仓库地址。' }; }
  if (!['https:', 'ssh:'].includes(parsed.protocol) || parsed.password || parsed.protocol === 'https:' && parsed.username || parsed.protocol === 'ssh:' && parsed.port) {
    return { error: '请使用平台的 HTTPS 仓库地址或标准 SSH 地址，不要在地址中填写密码或令牌。' };
  }
  const path = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const segments = path.split('/');
  if (!parsed.hostname.includes('.') || segments.length < 2 || segments.some(segment => !segment || /[\s?#%]/.test(segment)) || parsed.search || parsed.hash || parsed.hostname === 'github.com' && segments.length !== 2) {
    return { error: '请填写仓库首页或克隆地址，例如 https://github.com/owner/repository。' };
  }
  const host = parsed.host.toLowerCase();
  const provider = host === 'github.com' ? 'GitHub' : host === 'gitcode.com' ? 'GitCode' : host === 'gitlab.com' ? 'GitLab' : host === 'codehub.example.com' ? 'CodeHub' : host;
  return { repository: { value: path, label: path.split('/').join(' / '), url: `https://${host}/${path}`, host, provider } };
}

export function repositoryIdentity(url: string): string {
  const parsed = repositoryAddress(url);
  if (!parsed.repository) throw new Error(parsed.error);
  return parsed.repository.host === 'github.com' ? parsed.repository.url.toLowerCase() : parsed.repository.url;
}

export const previewRepositories: PreviewRepository[] = [
  'https://gitcode.com/openJiuwen/iCode',
  'https://github.com/Example-Org/example-manager',
  'https://github.com/openJiuwen-ai/iCode',
  'https://codehub.example.com/enterprise/agent-tools',
].map(address => {
  const result = repositoryAddress(address);
  if (!result.repository) throw new Error(result.error);
  return result.repository;
});
