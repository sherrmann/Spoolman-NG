import { Button, ConfigProvider, theme } from "antd";
import type { FilterDropdownProps } from "antd/es/table/interface";
import { useContext, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import "./filamentFilterMenu.css";

// The table recreates its filtered keys on refresh, even when the IDs are unchanged.
// Keep edits local for this opening so a refresh cannot discard an unconfirmed choice.
// Native buttons keep the whole catalogue available to screen readers and browser find.
export function FilamentFilterMenu({
  filters = [],
  selectedKeys,
  setSelectedKeys,
  confirm,
  label,
}: FilterDropdownProps & { label: string }) {
  const menu = useRef<HTMLDivElement>(null);
  const { token } = theme.useToken();
  const { locale } = useContext(ConfigProvider.ConfigContext);
  const [selected, setSelected] = useState(() => new Set(selectedKeys.map(String)));

  function focusOption() {
    menu.current?.querySelector<HTMLButtonElement>("button[tabindex='0']")?.focus();
  }

  useEffect(focusOption, []);

  function toggle(key: string) {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  }

  function apply() {
    // Preserve the standard menu's catalogue order, numeric IDs and empty key.
    setSelectedKeys(
      filters
        .filter(({ value }) => selected.has(String(value)))
        .map(({ value }) => (typeof value === "number" ? value : String(value))),
    );
    confirm();
  }

  function move(event: KeyboardEvent<HTMLDivElement>) {
    // rc-dropdown listens on window and would consume Tab before it reaches Reset or OK.
    if (event.key === "Tab" && !event.shiftKey) event.stopPropagation();
    const items = event.currentTarget.children;
    const index = Array.prototype.indexOf.call(items, event.target);
    if (index === -1) return;
    const keys: Record<string, number> = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index + items.length - 1) % items.length,
      Home: 0,
      End: items.length - 1,
    };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    (items[index] as HTMLButtonElement).tabIndex = -1;
    const next = items[keys[event.key]] as HTMLButtonElement;
    next.tabIndex = 0;
    next.focus();
  }

  return (
    <>
      <div
        ref={menu}
        className="filament-filter-menu"
        role="menu"
        aria-label={label}
        onKeyDown={move}
        style={
          {
            "--hover": token.controlItemBgHover,
            "--selected": token.controlItemBgActive,
            "--primary": token.colorPrimary,
            "--line": token.colorBorder,
          } as CSSProperties
        }
      >
        {filters.map(({ text, value }, index) => (
          <button
            key={String(value)}
            type="button"
            role="menuitemcheckbox"
            aria-checked={selected.has(String(value))}
            tabIndex={index === 0 ? 0 : -1}
            onClick={() => toggle(String(value))}
          >
            {text}
          </button>
        ))}
      </div>
      <div className="ant-table-filter-dropdown-btns">
        <Button
          type="link"
          size="small"
          disabled={!selected.size}
          onKeyDown={(event) => {
            if (event.key === "Tab") event.stopPropagation();
          }}
          onClick={() => {
            setSelected(new Set());
            focusOption();
          }}
        >
          {locale?.Table?.filterReset ?? "Reset"}
        </Button>
        <Button
          type="primary"
          size="small"
          onKeyDown={(event) => {
            if (event.key === "Tab" && event.shiftKey) event.stopPropagation();
          }}
          onClick={apply}
        >
          {locale?.Table?.filterConfirm ?? "OK"}
        </Button>
      </div>
    </>
  );
}
