// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function tracedJson<T = unknown>(name: string, input: RequestInfo | URL, init: RequestInit = {}): Promise<{ response: Response; value: T }> {
  void name
  return fetch(input, init).then(async response => {
    const body = await response.text()
    if (!body.trim()) throw new SyntaxError(`empty JSON response (${response.status})`)
    return { response, value: JSON.parse(body) as T }
  })
}

export async function observeBrowserOperation<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  body: (operation: { event(name: string, attributes: Record<string, string | number | boolean>, error?: unknown): void }) => Promise<T>,
): Promise<T> {
  void name
  void attributes
  return await body({ event: () => undefined })
}
