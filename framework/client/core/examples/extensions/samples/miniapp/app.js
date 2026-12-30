// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const output = document.querySelector('#output')
window.addEventListener('message', event => {
  if (event.source !== parent || event.data?.protocol !== 'icode-teams') return
  output.textContent = JSON.stringify(event.data, null, 2)
})
document.querySelector('#state').onclick = () => parent.postMessage({ protocol: 'icode-teams', version: 1, id: crypto.randomUUID(), method: 'client.state.read', params: {} }, '*')
