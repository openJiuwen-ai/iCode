// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  Component,
  type CSSProperties,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Button, ConfigProvider, Drawer, theme } from "antd";
import { createReactMountHost, reactRootIdentifierPrefix } from "../../../../../framework/client/ui/src/contracts/react-root.js";
import {
  prefersReducedMotion,
  type UiMountContext,
  type UiRegionRequest,
  type UiRegionMount,
} from "../../../../../framework/client/ui/src/contracts/ui.js";

import { colors, s } from "./styles.js";
import type { RealWorkTarget } from "./contract.js";
export { colors, s } from "./styles.js";
export function Action({
  children,
  onClick,
  primary,
  disabled,
  title,
  style,
}: {
  children: ReactNode;
  onClick?(): void;
  primary?: boolean;
  disabled?: boolean;
  title?: string;
  style?: CSSProperties;
}) {
  return (
    <Button
      type={primary ? "primary" : "default"}
      disabled={disabled}
      title={title}
      onClick={onClick}
      style={{
        fontSize: "var(--ui-font-size-caption)",
        borderRadius: 6,
        ...style,
      }}
    >
      {children}
    </Button>
  );
}
export function Link({
  children,
  onClick,
}: {
  children: ReactNode;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        border: 0,
        background: "transparent",
        color: colors.purple,
        padding: 0,
        font: "inherit",
        cursor: "pointer",
        textAlign: "left",
      }}
    >
      {children}
    </button>
  );
}
export function Tag({
  children,
  tone = "",
}: {
  children: ReactNode;
  tone?: string;
}) {
  const green = /已|通过|confirmed|done/.test(tone),
    amber = /issue|退回|阻塞|待补充/.test(tone);
  return (
    <span
      style={{
        display: "inline-flex",
        padding: "2px 6px",
        borderRadius: 4,
        fontSize: "var(--ui-font-size-eyebrow)",
        whiteSpace: "nowrap",
        color: green ? colors.green : amber ? colors.amber : colors.purple,
        background: green
          ? "var(--ui-color-success-soft)"
          : amber
            ? "var(--ui-color-warning-soft)"
            : colors.tint,
      }}
    >
      {children}
    </span>
  );
}
export function Tabs<T extends string>({
  items,
  value,
  onChange,
}: {
  items: readonly (readonly [T, string])[];
  value: T;
  onChange(value: T): void;
}) {
  return (
    <nav style={s.tabs}>
      {items.map(([id, label]) => (
        <button
          key={id}
          type="button"
          aria-current={id === value ? "page" : undefined}
          onClick={() => onChange(id)}
          style={{
            border: 0,
            borderBottom: `2px solid ${id === value ? colors.purple : "transparent"}`,
            padding: "15px 0",
            color: id === value ? colors.purple : colors.muted,
            background: "transparent",
            font: "inherit",
            cursor: "pointer",
          }}
        >
          {label}
        </button>
      ))}
    </nav>
  );
}
export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section style={{ ...s.stack, gap: "var(--ui-space-1)" }}>
      <h3 style={s.h2}>{title}</h3>
      {children}
    </section>
  );
}
export function EditorDrawer({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <><Action onClick={() => setOpen(true)}>{title}</Action>{open && <Detail viewport modal={false} title={title} onClose={() => setOpen(false)}>{children}</Detail>}</>;
}
export function PublishWorkSelection({ context, target, clearOnUnmount = false }: { context: UiMountContext; target: RealWorkTarget | null; clearOnUnmount?: boolean }) {
  const serialized = JSON.stringify(target);
  useEffect(() => {
    context.emitIntent?.({ type: "work-selection", target: JSON.parse(serialized) });
    return () => { if (clearOnUnmount) context.emitIntent?.({ type: "work-selection", target: null }); };
  }, [context, serialized, clearOnUnmount]);
  return null;
}
export function Detail({
  title,
  open = true,
  onClose,
  children,
  width = 620,
  modal = true,
  viewport = false,
  zIndex,
  portal = false,
}: {
  title: string;
  open?: boolean;
  onClose(): void;
  children: ReactNode;
  width?: number;
  modal?: boolean;
  viewport?: boolean;
  zIndex?: number;
  portal?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef(
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  useEffect(
    () => () => {
      if (modal && trigger.current?.isConnected) trigger.current.focus();
    },
    [modal],
  );
  return (
    <Drawer
      zIndex={zIndex}
      panelRef={panel}
      autoFocus={modal}
      afterOpenChange={(visible) => {
        if (visible && modal)
          panel.current?.focus({ preventScroll: true });
      }}
      title={title}
      open={open}
      onClose={onClose}
      size={width}
      mask={modal}
      focusable={{ trap: modal, focusTriggerAfterClose: modal }}
      aria-modal={modal}
      getContainer={portal ? undefined : false}
      styles={{
        root: { position: viewport ? "fixed" : "absolute" },
        mask: { background: "var(--ui-color-workspace-overlay)" },
        content: { background: colors.bg, color: colors.ink },
        body: { fontSize: "var(--ui-font-size-caption)" },
      }}
      destroyOnHidden
    >
      <div style={s.stack}>{children}</div>
    </Drawer>
  );
}
export function Region({
  context,
  target,
  input,
  onIntent,
  stretch = false,
  retainKey,
  optional = false,
  onAbsent,
}: {
  context: UiMountContext;
  target: string;
  input?: unknown;
  onIntent?: UiRegionRequest["onIntent"];
  stretch?: boolean;
  retainKey?: string;
  optional?: boolean;
  onAbsent?: (absent: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const regionPresence = useMemo(
    () => (optional ? context.regions?.observe?.(target) : undefined),
    [optional, context.regions, target],
  );
  const subscribePresence = useCallback(
    (listener: () => void) => (regionPresence ? regionPresence.subscribe(listener) : context.regions?.subscribe?.(listener) ?? (() => {})),
    [regionPresence, context.regions],
  );
  const optionalPresent = useSyncExternalStore(
    subscribePresence,
    () => {
      if (!optional) return true;
      if (!context.regions) return false;
      if (regionPresence) return regionPresence.read();
      if (context.regions.has) return context.regions.has(target);
      return true;
    },
  );
  const absent = optional && !optionalPresent;
  const mounted = useRef<UiRegionMount | undefined>(undefined);
  const inputKey = JSON.stringify(input);
  const hasIntent = onIntent !== undefined;
  const latest = useRef({ context, input, onIntent, onAbsent });
  useLayoutEffect(() => { latest.current = { context, input, onIntent, onAbsent }; }, [context, input, onIntent, onAbsent]);
  useEffect(() => {
    if (optional) latest.current.onAbsent?.(absent);
  }, [optional, absent]);
  const owner = retainKey === undefined ? context : context.signal;
  const mountKey = retainKey ?? inputKey;
  useEffect(() => {
    if (absent) return;
    let active = true;
    try {
      const current = latest.current.context;
      if (!current.regions) {
        throw new Error("宿主未提供 UI 区域组合能力");
      }
      setError("");
      const dispose = current.regions.mount(ref.current!, {
        target,
        context: { ...current, route: current.navigation?.current() ?? current.route },
        input: latest.current.input,
        onIntent: hasIntent ? value => { if (active && !current.signal.aborted) latest.current.onIntent?.(value); } : undefined,
      });
      if (retainKey !== undefined && !dispose.update) { dispose(); throw new Error('区域提供者不支持保留输入更新'); }
      mounted.current = dispose;
      return () => { active = false; mounted.current = undefined; dispose(); };
    } catch (cause) {
      active = false;
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(failureMessage(cause, message));
    }
  }, [owner, target, mountKey, hasIntent, retainKey, absent]);
  useEffect(() => {
    if (retainKey === undefined || !mounted.current?.update) return;
    try { mounted.current.update({ target, context: { ...context, route: context.navigation?.current() ?? context.route }, input: latest.current.input, onIntent: value => latest.current.onIntent?.(value) }); }
    catch (cause) { setError(failureMessage(cause)); }
  }, [context, target, inputKey, retainKey]);
  if (absent) return null;
  return (
    <div style={{ minWidth: 0, ...(stretch ? { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } : {}) }}>
      {error && <p role="alert" style={{ flexShrink: 0 }}>{error}</p>}
      <div ref={ref} style={stretch ? { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } : undefined} />
    </div>
  );
}
function ThemeRoot({
  children,
  context,
  container,
  surface,
  stretch,
}: {
  children: ReactNode;
  context: UiMountContext;
  container: HTMLElement;
  surface?: "inherit";
  stretch?: boolean;
}) {
  if (!context.appearance) throw new Error("宿主未提供 UI API 6 主题能力");
  const appearance = context.appearance;
  const [dark, setDark] = useState(appearance.mode() === "dark");
  useEffect(
    () =>
      appearance.subscribe(() => {
        const nextDark = appearance.mode() === "dark";
        flushSync(() => setDark(nextDark));
      }),
    [appearance],
  );
  const css = getComputedStyle(container);
  const token = (name: string) => css.getPropertyValue(name).trim() || undefined;
  const workspace = token("--ui-color-workspace");
  const sunken = token("--ui-color-surface-sunken");
  const fill = token("--ui-color-fill");
  const control = token("--ui-color-control") ?? workspace;
  const controlDisabled = token("--ui-color-control-disabled") ?? sunken;
  const elevated = token("--ui-color-elevated") ?? workspace;
  const tableHeader = token("--ui-color-table-header") ?? sunken;
  const accent = token("--ui-color-workspace-accent");
  const primarySoft = token("--ui-color-primary-soft");
  const primaryFaint = token("--ui-color-primary-faint");
  const text = token("--ui-color-workspace-text");
  const textSecondary = token("--ui-color-text-secondary") ?? token("--ui-color-workspace-muted");
  const placeholder = token("--ui-color-placeholder") ?? token("--ui-color-workspace-muted");
  const textDisabled = token("--ui-color-text-disabled") ?? token("--ui-color-workspace-muted");
  const border = token("--ui-color-workspace-line");
  const borderStrong = token("--ui-color-border-strong") ?? border;
  return (
    <ConfigProvider
      theme={{
        algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        components: {
          Tooltip: {
            colorTextLightSolid: dark ? text : workspace,
          },
          Segmented: {
            trackBg: sunken,
            itemColor: textSecondary,
            itemHoverColor: text,
            itemHoverBg: primaryFaint,
            itemSelectedBg: primarySoft,
            itemSelectedColor: accent,
          },
          Table: {
            headerBg: tableHeader,
            headerColor: text,
            headerSplitColor: border,
            fixedHeaderSortActiveBg: tableHeader,
            footerBg: tableHeader,
            footerColor: text,
            borderColor: border,
            rowHoverBg: primaryFaint,
            stickyScrollBarBg: placeholder,
          },
          Tabs: {
            itemColor: textSecondary,
            itemHoverColor: text,
            itemSelectedColor: accent,
            inkBarColor: accent,
          },
          Collapse: {
            headerBg: sunken,
            contentBg: workspace,
            colorTextHeading: textSecondary,
          },
          Input: {
            colorBgContainer: control,
            activeBg: control,
            hoverBg: control,
            colorBorder: borderStrong,
          },
          Select: {
            selectorBg: control,
            clearBg: control,
            optionSelectedBg: primarySoft,
            colorBorder: borderStrong,
            colorTextPlaceholder: placeholder,
            colorTextDisabled: textDisabled,
            colorBgContainerDisabled: controlDisabled,
          },
          Tag: {
            defaultBg: fill,
            defaultColor: textSecondary,
          },
          Button: {
            defaultBg: control,
            defaultColor: text,
            defaultBorderColor: borderStrong,
            defaultHoverBg: primaryFaint,
            defaultHoverColor: accent,
            defaultHoverBorderColor: accent,
            defaultBgDisabled: controlDisabled,
            dashedBgDisabled: controlDisabled,
            borderColorDisabled: border,
            defaultShadow: 'none',
            primaryShadow: 'none',
            primaryColor: workspace,
            solidTextColor: workspace,
          },
        },
        token: {
          colorLink: accent,
          colorInfo: accent,
          colorPrimary: accent,
          colorTextLightSolid: workspace,
          colorPrimaryBg: primarySoft,
          colorPrimaryBgHover: primaryFaint,
          colorBorder: border,
          colorBorderSecondary: border,
          colorSplit: border,
          colorBgContainer: workspace,
          colorBgElevated: elevated,
          colorBgLayout: sunken,
          colorBgContainerDisabled: controlDisabled,
          colorText: text,
          colorTextSecondary: textSecondary,
          colorTextTertiary: placeholder,
          colorTextQuaternary: placeholder,
          colorTextPlaceholder: placeholder,
          colorTextDisabled: textDisabled,
          colorIcon: placeholder,
          colorIconHover: text,
          fontFamily: token("--ui-font-family-workspace"),
          fontSize: 13,
          borderRadius: 6,
          ...(prefersReducedMotion() ? { motion: false } : {}),
        },
      }}
    >
      <div
        style={
          surface === "inherit"
            ? {
                flex: 'inherit',
                minHeight: 'inherit',
                minWidth: 0,
                position: "relative",
                color: "inherit",
                font: "inherit",
                ...(stretch ? { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } : {}),
              }
            : { ...s.root, flex: 'inherit', minHeight: 'inherit', ...(stretch ? { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } : {}) }
        }
        onKeyDown={(event) => {
          if (context.signal.aborted) event.stopPropagation();
        }}
      >
        {children}
      </div>
    </ConfigProvider>
  );
}
export function mountReact(
  container: HTMLElement,
  context: UiMountContext,
  children: ReactNode,
  options: { surface?: "inherit"; stretch?: boolean } = {},
) {
  const { host, remove } = createReactMountHost(container);
  const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() });
  root.render(
    <DemoUiBoundary context={context}>
      <ThemeRoot
        context={context}
        container={container}
        surface={options.surface}
        stretch={options.stretch}
      >
        {children}
      </ThemeRoot>
    </DemoUiBoundary>,
  );
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    root.unmount();
    remove();
    context.setDirty(false);
  };
  context.signal.addEventListener("abort", dispose, { once: true });
  return () => {
    context.signal.removeEventListener("abort", dispose);
    dispose();
  };
}
class DemoUiBoundary extends Component<
  { context: UiMountContext; children: ReactNode },
  { error: string }
> {
  state = { error: "" };
  static getDerivedStateFromError(error: unknown) {
    return { error: failureMessage(error) };
  }
  componentDidCatch(error: unknown) {
    this.props.context.reportError(error);
  }
  render() {
    return this.state.error ? (
      <p role="alert">{this.state.error}</p>
    ) : (
      this.props.children
    );
  }
}
