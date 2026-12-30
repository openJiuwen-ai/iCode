// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedTaskMaterialReference } from '../../../contracts/task-materials.js'
import { downloadMaterial, previewMaterial } from './file-preview.js'
import { withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui';
import { contextIdentity, ownerCall, record } from '@icode-teams/plugin-sdk/ui/workspace';
import type { Material } from './experience-model.js';
export function groupMaterialVersions(materials: Material[]): Material[][] {
  const groups = new Map<string, Material[]>();
  for (const material of materials) {
    const group = groups.get(material.id) ?? [];
    if (!group.some(item => item.version === material.version)) group.push(material);
    groups.set(material.id, group);
  }
  return [...groups.values()].map(group => group.sort((a, b) => (b.version ?? 1) - (a.version ?? 1)));
}
export function resultMaterialVersions(materials: Material[], nodeId: string, resultId: string): Material[] {
  return materials.flatMap(item => {
    if (!item.links) return item.submissionId === resultId && (!item.nodeId || item.nodeId === nodeId) ? [item] : [];
    const links = item.links.filter(link => link.nodeId === nodeId && link.submissionId === resultId);
    return links.length ? [{ ...item, links }] : [];
  });
}
const maxBytes = 20 * 1024 * 1024;
type Version = { materialId: string; version: number };
type Pending = Version & { operations: Record<string, string>; uploaded: boolean; attempted: boolean };
export class ExperienceMaterials {
  private pending: Map<string, Pending>;
  private key: string;
  constructor(private context: UiMountContext, private projectId: string) { this.key = `task-material:${JSON.stringify([contextIdentity(context), projectId])}`; const raw = sessionStorage.getItem(this.key); this.pending = new Map(raw === null ? [] : JSON.parse(raw)); }
  private savePending() { sessionStorage.setItem(this.key, JSON.stringify([...this.pending])); }
  private call(taskId: string, action: string, input: Record<string, unknown>, operationId?: string) {
    return ownerCall(this.context, 'team-collaboration', { contractVersion: 1, action: `task.material.${action}`, scope: { projectId: this.projectId, taskId }, input, ...(operationId ? { operationId } : {}) }, this.context.signal).then(record);
  }
  async list(taskId: string): Promise<Material[]> {
    const result: Material[] = []; let cursor: string | undefined;
    for (let page = 0; page < 32; page++) {
      const value = await this.call(taskId, 'list', { limit: 100, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(value.materials) || !Array.isArray(value.links)) throw new Error('材料列表响应无效');
      const links = value.links.map(record);
      if (links.some(item => typeof item.current !== 'boolean')) throw new Error('材料关联缺少当前版本状态，请核对服务端版本');
      for (const raw of value.materials) {
        const material = record(raw);
        if (material.state !== 'published' || material.removedAt) continue;
        if (typeof material.materialId !== 'string' || !material.materialId || !Number.isSafeInteger(material.version) || Number(material.version) < 1 ||
          !['url', 'file', 'reference'].includes(String(material.kind))) throw new Error('材料身份或版本无效');
        const file = material.file ? record(material.file) : undefined;
        if (material.kind === 'file' && (!file || !Number.isSafeInteger(file.sizeBytes) || typeof file.sha256 !== 'string' || typeof file.contentType !== 'string')) throw new Error('缺少文件校验依据');
        const matchedLinks = links
          .filter(item => item.materialId === material.materialId && item.version === material.version)
          .map(item => ({
            linkId: typeof item.linkId === 'string' ? item.linkId : undefined,
            roundId: typeof item.roundId === 'string' ? item.roundId : undefined,
            current: item.current === true,
            nodeId: typeof item.nodeId === 'string' ? item.nodeId : undefined,
            submissionId: typeof item.resultId === 'string' ? item.resultId : undefined,
            deliverableKey: typeof item.deliverableKey === 'string' ? item.deliverableKey : undefined,
          }));
        const specificity = (item: { nodeId?: string; submissionId?: string; deliverableKey?: string }) =>
          (item.deliverableKey ? 4 : 0) + (item.submissionId ? 2 : 0) + (item.nodeId ? 1 : 0);
        const primaryLink = matchedLinks.slice().sort((left, right) => specificity(right) - specificity(left))[0];
        result.push({
          id: String(material.materialId),
          version: Number(material.version),
          title: String(material.name),
          kind: material.kind === 'url' ? '链接' : '文件',
          url: material.kind === 'url' && typeof material.url === 'string' ? material.url : '',
          author: String(material.createdBy),
          at: String(material.createdAt),
          file: file ? { sizeBytes: Number(file.sizeBytes), contentType: String(file.contentType), sha256: String(file.sha256) } : undefined,
          size: file ? Number(file.sizeBytes) : undefined,
          nodeId: primaryLink?.nodeId,
          submissionId: primaryLink?.submissionId,
          deliverableKey: primaryLink?.deliverableKey,
          links: matchedLinks,
          sourcePath: typeof material.sourcePath === 'string' ? material.sourcePath : undefined,
        });
      }
      if (!value.hasMore) return result;
      if (typeof value.nextCursor !== 'string' || value.nextCursor === cursor) throw new Error('材料分页游标无效'); cursor = value.nextCursor;
    }
    throw new Error('材料列表超出本页读取范围');
  }
  async save(taskId: string, material: Omit<Material, 'id' | 'author' | 'at'>, roundId?: string, file?: File) {
    if (file && file.size > maxBytes) throw new Error('文件上限为 20 MiB');
    const sha256 = file ? [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join('') : undefined;
    const key = JSON.stringify([taskId, material, sha256]);
    let pending = this.pending.get(key);
    if (!pending) { pending = { materialId: crypto.randomUUID(), version: 1, operations: {}, uploaded: false, attempted: false }; this.pending.set(key, pending); this.savePending(); }
    const version = { materialId: pending.materialId, version: pending.version };
    const step = (action: string, input: Record<string, unknown>) => { pending.operations[action] ??= crypto.randomUUID(); this.savePending(); return this.call(taskId, action, input, pending.operations[action]); };
    if (file) {
      if (!pending.uploaded) {
        await step('prepare', { ...version, name: file.name, contentType: file.type || 'application/octet-stream', sizeBytes: file.size, sha256 });
        if (!this.context.observation) throw new Error('客户端观测能力不可用');
        const reference = { kind: 'task-material', scope: { projectId: this.projectId, taskId }, ...version };
        const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(reference)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        pending.attempted = true; this.savePending();
        const response = await this.context.observation.tracedFetch('task.material.upload', '/api/business/team-collaboration-server/content-upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-icode-content-reference': encoded, 'x-icode-expected-identity': JSON.stringify(contextIdentity(this.context)) }, body: file, signal: this.context.signal, redirect: 'error' });
        if (response.status === 409) {
          await response.body?.cancel();
          await step('complete', version);
        } else {
          if (!response.ok) { await response.body?.cancel(); throw withDiagnosticId(new Error(`文件上传未确认（${response.status}），请重试原文件`), response); }
          const receipt = record(await response.json());
          if (receipt.uploaded !== true || receipt.sizeBytes !== file.size || receipt.sha256 !== sha256) throw new Error('上传回执不匹配');
        }
        pending.uploaded = true; this.savePending();
      }
      await step('complete', version);
    } else await step('reference', { ...version, name: material.title, kind: 'url', url: material.url });
    await step('publish', version);
    if (material.nodeId) { if (!roundId) throw new Error('材料关联缺少当前节点轮次'); await step('link', { ...version, linkId: pending.operations.linkId ??= crypto.randomUUID(), nodeId: material.nodeId, roundId, ...(material.submissionId ? { resultId: material.submissionId, resultVersion: 1 } : {}), ...(material.deliverableKey ? { deliverableKey: material.deliverableKey } : {}) }); }
    this.savePending();
  }
  async remove(taskId: string, materialId: string, version = 1) {
    await this.call(taskId, 'remove', { materialId, version }, crypto.randomUUID());
    let cleared = false;
    for (const [key, entry] of this.pending) {
      if (entry.materialId === materialId && entry.version === version) {
        this.pending.delete(key);
        cleared = true;
      }
    }
    if (cleared) this.savePending();
  }
  private active?: { close(): void; versions: string[] };
  reconcilePreview(materials: Material[]) {
    if (!this.active) return;
    const available = new Set(materials.map(m => JSON.stringify([m.id, m.version])));
    if (this.active.versions.some(version => !available.has(version))) this.closePreview();
  }
  closePreview() {
    this.active?.close();
    this.active = undefined;
  }
  private version(taskId: string, material: Material, adopted: { materialId: string; version: number }[] = []) {
    const badges = [];
    if (adopted.some(ref => ref.materialId === material.id && ref.version === material.version)) badges.push('已采用');
    if (material.links?.some(link => link.current)) badges.push('当前提交');
    const ref = checkedTaskMaterialReference({ kind: 'task-material', scope: { projectId: this.projectId, taskId },
      materialId: material.id, version: material.version });
    return { key: JSON.stringify([this.projectId, taskId, ref.materialId, ref.version]), label: 'v' + ref.version,
      name: material.title, componentId: 'team-collaboration-server', reference: { ...ref }, expected: material.file, badges };
  }
  preview(taskId: string, selected: Material, groups: Material[][], adopted: { materialId: string; version: number }[] = []) {
    const files = groups.map(versions => versions.filter(m => m.kind === '文件').map(m => this.version(taskId, m, adopted))).filter(group => group.length);
    const handle = previewMaterial(this.context, this.version(taskId, selected), files);
    const versions = groups.flat().filter(m => m.kind === '文件').map(m => JSON.stringify([m.id, m.version]));
    this.active = { close: handle.close, versions };
    void handle.closed.then(() => { if (this.active?.close === handle.close) this.active = undefined; });
  }
  async download(taskId: string, material: Material) {
    await downloadMaterial(this.context, this.version(taskId, material));
  }
}
