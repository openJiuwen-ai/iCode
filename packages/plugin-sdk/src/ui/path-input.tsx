// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useState, type CSSProperties, type FocusEventHandler, type KeyboardEventHandler, type ReactNode, type Ref } from 'react'
import { AutoComplete, Button, Input, Space, type InputRef } from 'antd'
import { FileOutlined, FolderOpenOutlined } from '@ant-design/icons'
import type { PathPickMode, PathPickSuggestion, PathPickTarget, UiPathPicker } from '../../../../framework/client/ui/src/contracts/path-picker.js'

export interface PathInputProps {
  pathPicker?: UiPathPicker
  mode?: PathPickMode
  target?: PathPickTarget
  pickerTitle?: string
  showHidden?: boolean
  extensions?: readonly string[]
  suggestedPaths?: readonly PathPickSuggestion[]
  confirmText?: string
  value: string
  onChange: (value: string) => void
  onPicked?: (path: string) => void
  name?: string
  placeholder?: string
  ariaLabel?: string
  browseAriaLabel?: string
  browseLabel?: string
  required?: boolean
  disabled?: boolean
  readOnly?: boolean
  allowClear?: boolean
  size?: 'small' | 'middle' | 'large'
  status?: '' | 'error' | 'warning'
  autoFocus?: boolean
  style?: CSSProperties
  inputRef?: Ref<InputRef>
  onPressEnter?: KeyboardEventHandler<HTMLInputElement>
  onBlur?: FocusEventHandler<HTMLInputElement>
  autoCompleteOptions?: Array<{ value: string; label?: ReactNode }>
}

export function PathInput({
  pathPicker,
  mode = 'directory',
  target,
  pickerTitle,
  showHidden,
  extensions,
  suggestedPaths,
  confirmText,
  value,
  onChange,
  onPicked,
  name,
  placeholder,
  ariaLabel,
  browseAriaLabel,
  browseLabel,
  required,
  disabled,
  readOnly,
  allowClear,
  size,
  status,
  autoFocus,
  style,
  inputRef,
  onPressEnter,
  onBlur,
  autoCompleteOptions,
}: PathInputProps) {
  const [picking, setPicking] = useState(false)
  const canPick = Boolean(pathPicker)

  const browse = async () => {
    if (!pathPicker || disabled || readOnly || picking) return
    setPicking(true)
    try {
      const result = await pathPicker.pick({
        mode,
        ...(target ? { target } : {}),
        ...(pickerTitle ? { title: pickerTitle } : {}),
        ...(value.trim() ? { initialPath: value.trim() } : {}),
        ...(showHidden !== undefined ? { showHidden } : {}),
        ...(extensions ? { extensions } : {}),
        ...(suggestedPaths ? { suggestedPaths } : {}),
        ...(confirmText ? { confirmText } : {}),
      })
      if (!result.cancelled && result.path) {
        onChange(result.path)
        onPicked?.(result.path)
      }
    } finally {
      setPicking(false)
    }
  }

  const button = canPick ? (
    <Button
      htmlType="button"
      size={size}
      disabled={disabled || readOnly}
      loading={picking}
      icon={mode === 'file' ? <FileOutlined /> : <FolderOpenOutlined />}
      aria-label={browseAriaLabel ?? (mode === 'file' ? '浏览选择文件' : '浏览选择目录')}
      onClick={() => void browse()}
    >
      {browseLabel}
    </Button>
  ) : null

  if (autoCompleteOptions !== undefined) {
    const field = (
      <AutoComplete
        size={size}
        aria-label={ariaLabel}
        placeholder={placeholder}
        style={{ flex: 1, minWidth: 160 }}
        value={value}
        disabled={disabled}
        status={status}
        onChange={onChange}
        options={autoCompleteOptions}
        filterOption={(query, option) =>
          typeof option?.value === 'string' && option.value.toLowerCase().includes(query.toLowerCase())
        }
      />
    )
    if (!button) return field
    return (
      <Space.Compact style={{ width: '100%', ...style }}>
        {field}
        {button}
      </Space.Compact>
    )
  }

  const input = (
    <Input
      ref={inputRef}
      name={name}
      size={size}
      required={required}
      disabled={disabled}
      readOnly={readOnly}
      allowClear={allowClear}
      status={status}
      autoFocus={autoFocus}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      onChange={event => onChange(event.target.value)}
      onPressEnter={onPressEnter}
      onBlur={onBlur}
    />
  )

  if (!button) return input
  return (
    <Space.Compact style={{ width: '100%', ...style }}>
      {input}
      {button}
    </Space.Compact>
  )
}
