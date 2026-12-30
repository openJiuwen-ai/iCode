// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

try{const stored=localStorage.getItem('ui.theme');document.documentElement.dataset.theme=stored==='dark'||stored==='light'?stored:matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}catch(error){document.documentElement.dataset.theme='light'}
