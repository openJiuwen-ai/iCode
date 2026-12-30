// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui } from '@icode-teams/plugin-sdk/ui'
import type { ConfigurationField } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export function mountInvalidConfigurationField(container: HTMLElement, field: ConfigurationField, message: string, openRaw: () => void, signal: AbortSignal): void {
  const doc = container.ownerDocument, box = doc.createElement('section'), label = doc.createElement('p'), error = doc.createElement('p')
  box.dataset.fieldError = field.id; box.dataset.wide = ''; label.textContent = field.label
  error.className = ui.note; error.setAttribute('role', 'alert'); error.textContent = message
  const original = doc.createElement('details'), summary = doc.createElement('summary'), value = doc.createElement('pre')
  summary.textContent = '查看原值'; value.textContent = field.sensitive ? '敏感值已隐藏，请在原始配置文件中查看。' : field.value
  original.append(summary, value)
  const edit = doc.createElement('button'); edit.type = 'button'; edit.className = ui.button; edit.textContent = '查看原始配置'
  edit.addEventListener('click', openRaw, {signal})
  box.append(label, error, original, edit); container.append(box)
}

export function mountCollectionControl(container:HTMLElement, field:ConfigurationField, signal:AbortSignal, readOnly:boolean, changed:(value:string)=>void, error:(message:string)=>void):void {
  const doc=container.ownerDocument
  let value: unknown
  try { value=field.value===''?(field.kind==='map'?{}:[]):JSON.parse(field.value) }
  catch { throw new Error(`${field.label}的格式不正确，请在原始配置文件中修改。`) }
  const button=(label:string,action:()=>void)=>{const b=doc.createElement('button');b.type='button';b.className=ui.button;b.textContent=label;b.disabled=readOnly;b.dataset.fixed=String(readOnly);b.addEventListener('click',action,{signal});return b}
  const input=(label:string,value:string,kind='text',choices?:Array<[string,string]>)=>{
    const c=doc.createElement(kind==='select'?'select':kind==='textarea'?'textarea':'input');c.setAttribute('aria-label',label);c.disabled=readOnly&&c instanceof HTMLSelectElement;c.dataset.fixed=String(readOnly&&c instanceof HTMLSelectElement);if(c instanceof HTMLInputElement||c instanceof HTMLTextAreaElement)c.readOnly=readOnly
    if(c instanceof HTMLInputElement)c.type=kind==='number'?'number':kind==='password'?'password':'text'
    if(c instanceof HTMLSelectElement){for(const [v,label] of choices??[]){const option=doc.createElement('option');option.value=v;option.textContent=label;c.append(option)}if(![...c.options].some(o=>o.value===value)){const o=doc.createElement('option');o.value=value;o.textContent=value?`${value}（当前配置）`:'请选择';c.prepend(o)}}
    c.value=value;return c
  }
  const commit=(value:unknown)=>{if(!readOnly)changed(JSON.stringify(value))}
  container.dataset.collection=field.kind
  if(field.kind==='checklist'){
    if(!Array.isArray(value)||value.some(v=>typeof v!=='string'))throw new Error(`${field.label} 必须是名称列表`)
    const selected=new Set<string>(value),choices=[...(field.choices??[])]
    for(const name of selected)if(!choices.some(([v])=>v===name))choices.push([name,`${name}（原生扩展）`])
    for(const [name,title] of choices){const label=doc.createElement('label'),check=doc.createElement('input');check.type='checkbox';check.checked=selected.has(name);check.disabled=readOnly;check.dataset.fixed=String(readOnly);check.addEventListener('change',()=>{if(check.checked)selected.add(name);else selected.delete(name);commit([...selected])},{signal});label.append(check,doc.createTextNode(title));container.append(label)}return
  }
  if(field.kind==='map'){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.values(value).some(v=>typeof v!=='string'))throw new Error(`${field.label} 不是字符串映射，请在原始文件中保留其扩展值`)
    const entries=Object.entries(value).map(([key,value])=>({key,value:value as string}))
    const commitMap=()=>{const keys=new Set<string>(),result:Record<string,string>=Object.create(null);for(const row of entries){if(!row.key.trim())throw new Error('请填写名称');if(keys.has(row.key))throw new Error('名称不能重复');keys.add(row.key);result[row.key]=row.value}commit(result)}
    const draw=()=>{container.replaceChildren();entries.forEach((entry,index)=>{const row=doc.createElement('div');row.dataset.collectionRow='';const key=input(`${field.label} ${index+1} 名称`,entry.key),v=input(`${field.label} ${index+1} 值`,entry.value,field.choices?'select':field.sensitive?'password':'text',field.choices);for(const c of [key,v])c.addEventListener('change',()=>{entry.key=key.value;entry.value=v.value;try{commitMap()}catch(e){error(failureMessage(e))}},{signal});row.append(key,v);if(field.sensitive&&v instanceof HTMLInputElement)row.append(button('显示',()=>{v.type=v.type==='password'?'text':'password'}));row.append(button('移除',()=>{entries.splice(index,1);try{commitMap()}catch(e){error(failureMessage(e));draw()}}));container.append(row)});if(!readOnly)container.append(button(`＋ 添加${field.label}`,()=>{entries.push({key:'',value:field.choices?.[0]?.[0]??''});draw()}))};draw();return
  }
  if(!Array.isArray(value))throw new Error(`${field.label} 必须是列表`)
  if(field.kind==='list'){
    if(value.some(v=>typeof v!=='string'))throw new Error(`${field.label} 包含其他原生类型，请直接编辑原始文件`)
    const entries:string[]=[...value]
    const draw=()=>{container.replaceChildren();entries.forEach((entry,index)=>{const row=doc.createElement('div');row.dataset.collectionRow='';const c=input(`${field.label} ${index+1}`,entry);c.addEventListener('change',()=>{entries[index]=c.value;commit(entries)},{signal});row.append(c,button('移除',()=>{entries.splice(index,1);commit(entries)}));container.append(row)});if(!readOnly){container.append(button(`＋ 添加${field.label}`,()=>{entries.push('');draw()}));if(field.unsetLabel&&field.value!=='')container.append(button(field.unsetLabel,()=>changed('')))}};draw();return
  }
  const entries=value.map(v=>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error(`${field.label} 条目必须是对象`);return {...v} as Record<string,unknown>})
  const draw=()=>{container.replaceChildren();entries.forEach((entry,index)=>{const row=doc.createElement('section');row.dataset.collectionEntry='';const header=doc.createElement('header'),title=doc.createElement('strong');title.textContent=`${field.label} ${index+1}`;header.append(title,button('移除',()=>{entries.splice(index,1);commit(entries)}));row.append(header);const grid=doc.createElement('div');grid.dataset.fields='';for(const column of field.columns??[]){const label=doc.createElement('label');label.className=ui.field;label.textContent=column.label;const c=input(`${field.label} ${index+1} ${column.label}`,entry[column.key]===undefined?'':String(entry[column.key]),column.kind,column.choices);c.addEventListener('change',()=>{if(column.kind==='number'&&c.value!==''&&!Number.isFinite(Number(c.value))){error('请填写有效数字');return}if(c.value==='')delete entry[column.key];else entry[column.key]=column.kind==='number'?Number(c.value):c.value;commit(entries)},{signal});label.append(c);if(column.kind==='textarea')label.dataset.wide='';grid.append(label)}row.append(grid);container.append(row)});if(!readOnly)container.append(button(`＋ 添加${field.label}`,()=>{entries.push({});draw()}))};draw()
}
