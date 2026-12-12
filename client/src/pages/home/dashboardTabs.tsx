import { EllipsisOutlined } from "@ant-design/icons";
import { useTranslate } from "@refinedev/core";
import { Button, Dropdown, Tabs, theme } from "antd";
import type { TabsProps } from "antd";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CSSProperties, KeyboardEvent } from "react";

type Items = NonNullable<TabsProps["items"]>;
type BarProps = Pick<Parameters<NonNullable<TabsProps["renderTabBar"]>>[0], "id" | "activeKey" | "onTabClick">;

function DashboardTabBar({ items, id, activeKey, onTabClick }: BarProps & { items: Items }) {
  const translate = useTranslate();
  const { i18n } = useTranslation();
  const direction = i18n.dir?.() === "rtl" ? "rtl" : undefined;
  const { token } = theme.useToken();
  const row = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [overflowKeys, setOverflowKeys] = useState<string[]>([]);

  // Measure the intrinsic strip against the whole row. Reserving space for More must
  // not itself make a previously overflowing row continue to report overflow.
  useLayoutEffect(() => {
    if (!row.current || !list.current) return;
    const container = row.current;
    const strip = list.current;
    const measure = () => {
      const clipped = strip.offsetWidth > container.clientWidth;
      setOverflows(clipped);
      if (!clipped) setMenuOpen(false);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(strip);
    return () => observer.disconnect();
  }, []);

  const reveal = useCallback(
    (key: string) => {
      const tab = document.getElementById(`${id}-tab-${key}`);
      const view = viewport.current;
      if (!tab || !view) return;
      const bounds = view.getBoundingClientRect();
      const { left, right } = tab.getBoundingClientRect();
      // Scroll only the tab strip, keeping the dashboard at its current page position.
      if (left < bounds.left) view.scrollLeft += left - bounds.left;
      else if (right > bounds.right) view.scrollLeft += right - bounds.right;
    },
    [id],
  );

  useLayoutEffect(() => {
    reveal(activeKey);
  }, [reveal, activeKey, overflows]);

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      case "ArrowLeft":
        next = index + (rtl ? 1 : -1);
        break;
      case "ArrowRight":
        next = index + (rtl ? -1 : 1);
        break;
      default:
        return;
    }
    event.preventDefault();
    const key = items[(next + items.length) % items.length].key;
    document.getElementById(`${id}-tab-${key}`)?.focus({ preventScroll: true });
    onTabClick(key, event);
  }

  function onMenuOpen(open: boolean) {
    if (open && viewport.current) {
      const { left, right } = viewport.current.getBoundingClientRect();
      setOverflowKeys(
        items
          .filter(({ key }) => {
            const tab = document.getElementById(`${id}-tab-${key}`)?.getBoundingClientRect();
            return tab && (tab.left < left - 0.5 || tab.right > right + 0.5);
          })
          .map(({ key }) => key),
      );
    }
    setMenuOpen(open);
  }

  return (
    <div
      ref={row}
      dir={direction}
      className="dashboard-tab-bar"
      style={
        {
          "--dashboard-tab-active": token.colorPrimary,
          "--dashboard-tab-divider": token.colorBorderSecondary,
        } as CSSProperties
      }
    >
      <div ref={viewport} className="dashboard-tab-viewport">
        <div ref={list} className="dashboard-tab-list" role="tablist" aria-label={translate("dashboard.title")}>
          {items.map(({ key, label }, index) => (
            <button
              key={key}
              id={`${id}-tab-${key}`}
              type="button"
              role="tab"
              aria-selected={activeKey === key}
              aria-controls={`${id}-panel-${key}`}
              tabIndex={activeKey === key ? 0 : -1}
              onFocus={() => reveal(key)}
              onClick={(event) => onTabClick(key, event)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {overflows && (
        <Dropdown
          trigger={["click"]}
          autoFocus
          open={menuOpen}
          onOpenChange={onMenuOpen}
          menu={{
            id: `${id}-more-menu`,
            "aria-label": translate("mobile_nav.more"),
            direction,
            items: items.filter(({ key }) => overflowKeys.includes(key)).map(({ key, label }) => ({ key, label })),
            onClick: ({ key, domEvent }) => {
              setMenuOpen(false);
              document.getElementById(`${id}-tab-${key}`)?.focus({ preventScroll: true });
              onTabClick(key, domEvent);
            },
          }}
        >
          <Button
            type="text"
            className="dashboard-tab-more"
            icon={<EllipsisOutlined />}
            aria-label={translate("mobile_nav.more")}
            aria-haspopup="menu"
            aria-controls={menuOpen ? `${id}-more-menu` : undefined}
            aria-expanded={menuOpen}
          />
        </Dropdown>
      )}
    </div>
  );
}

export function DashboardTabs({ defaultActiveKey, items }: { defaultActiveKey: string; items: Items }) {
  return (
    <Tabs
      id="dashboard-breakdown"
      defaultActiveKey={defaultActiveKey}
      items={items}
      renderTabBar={(props) => <DashboardTabBar {...props} items={items} />}
    />
  );
}
