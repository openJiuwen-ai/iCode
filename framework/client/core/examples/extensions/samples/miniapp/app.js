// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

// The host serves this sandboxed frame from its own HTTP(S) origin.
const hostOrigin = window.location.origin
if (hostOrigin === 'null' || window.parent === window) throw new Error('Expected an embedded Teams miniapp')
const output = document.querySelector('#output')
window.addEventListener('message', event => {
  if (event.origin !== hostOrigin || event.source !== window.parent || event.data?.protocol !== 'icode-teams') return
  output.textContent = JSON.stringify(event.data, null, 2)
})
document.querySelector('#state').onclick = () => window.parent.postMessage({ protocol: 'icode-teams', version: 1, id: crypto.randomUUID(), method: 'client.state.read', params: {} }, hostOrigin)
