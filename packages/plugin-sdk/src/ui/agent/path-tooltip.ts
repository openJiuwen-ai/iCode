// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui } from '../../../../../framework/client/ui/src/contracts/ui.js'

export function pathTooltip(element:HTMLElement,content:()=>string,signal:AbortSignal,placementAnchor:HTMLElement=element) {
  if(signal.aborted)return ()=>{}
  const doc=element.ownerDocument
  const events=new AbortController(),eventSignal=events.signal
  let popup:HTMLElement|undefined,timer:ReturnType<typeof setTimeout>|undefined,popupHovered=false
  const hide=()=>{if(timer)clearTimeout(timer);if(popup)popup.hidden=true;popupHovered=false;element.removeAttribute('aria-describedby')}
  const later=()=>{if(timer)clearTimeout(timer);if(!popupHovered&&doc.activeElement!==element)timer=setTimeout(hide,250)}
  const show=()=>{
    if(signal.aborted)return
    if(timer)clearTimeout(timer)
    const value=content();if(!value){hide();return}
    if(!popup){popup=doc.createElement('div');popup.id='agent-path-'+Array.from(crypto.getRandomValues(new Uint32Array(4)),value=>value.toString(16)).join('-');popup.setAttribute('role','tooltip');popup.className=ui.note
      if(element.closest('[data-no-copy]'))popup.dataset.noCopy=''
      Object.assign(popup.style,{position:'fixed',zIndex:'10000',maxWidth:'min(640px, calc(100vw - 32px))',maxHeight:'50vh',overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere',userSelect:'text',padding:'var(--ui-space-2)',border:'1px solid var(--ui-color-border)',borderRadius:'var(--ui-radius)',background:'var(--ui-color-surface)',color:'var(--ui-color-text)',boxShadow:'var(--ui-shadow-card)'})
      popup.addEventListener('mouseenter',()=>{popupHovered=true;if(timer)clearTimeout(timer)},{signal:eventSignal});popup.addEventListener('mouseleave',()=>{popupHovered=false;later()},{signal:eventSignal});(element.closest('dialog')??doc.body).append(popup)
    }
    popup.hidden=false;popup.textContent=value;element.setAttribute('aria-describedby',popup.id)
    const rect=placementAnchor.getBoundingClientRect(),height=popup.offsetHeight,viewport=doc.documentElement.clientHeight
    const top=rect.bottom+6+height<=viewport-16?rect.bottom+6:rect.top-height-6
    popup.style.left=Math.max(16,Math.min(rect.left,doc.documentElement.clientWidth-popup.offsetWidth-16))+'px';popup.style.top=Math.max(16,Math.min(top,viewport-height-16))+'px'
  }
  if(element.tabIndex<0)element.tabIndex=0
  const updates=new MutationObserver(()=>{if(popup&&!popup.hidden)show()})
  updates.observe(element,{attributes:true,attributeFilter:['data-details']})
  element.addEventListener('mouseenter',show,{signal:eventSignal});element.addEventListener('focus',show,{signal:eventSignal});element.addEventListener('input',()=>{if(popup)show()},{signal:eventSignal})
  element.addEventListener('mouseleave',later,{signal:eventSignal});element.addEventListener('blur',later,{signal:eventSignal});element.addEventListener('keydown',event=>{if(event.key==='Escape')hide()},{signal:eventSignal})
  const dispose=()=>{hide();updates.disconnect();popup?.remove();popup=undefined;events.abort();signal.removeEventListener('abort',dispose)}
  signal.addEventListener('abort',dispose,{once:true})
  return dispose
}
