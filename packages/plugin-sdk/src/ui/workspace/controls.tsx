// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Children, isValidElement, useState, type CSSProperties, type ReactNode } from "react";
import { Select } from "antd";

export function FormSelect({ children, value, defaultValue, name, onChange, style, disabled, required, variant, ...accessibility }: {
  variant?: "outlined" | "borderless"; children: ReactNode; value?: string; defaultValue?: string; name?: string; disabled?: boolean; required?: boolean;
  onChange?(value: string): void; style?: CSSProperties; "aria-label"?: string;
}) {
  const options = Children.toArray(children).map(child => {
    if (!isValidElement<{ value: string | number; disabled?: boolean; children: ReactNode }>(child) || child.type !== "option") throw new Error("选择控件的选项格式无效");
    return { value: String(child.props.value), label: child.props.children, disabled: child.props.disabled };
  });
  const [selected, setSelected] = useState(() => defaultValue ?? options[0]?.value ?? "");
  const current = value ?? selected;
  const themedStyle = Object.fromEntries(Object.entries(style ?? {}).filter(([key]) => !["padding", "border", "background"].includes(key)));
  return <><Select {...accessibility} variant={variant} aria-required={required} value={current} disabled={disabled} style={{ minWidth: 120, ...themedStyle }} options={options} onChange={next => { setSelected(next); onChange?.(next); }} />{name && <input type="hidden" name={name} value={current} disabled={disabled} />}</>;
}
