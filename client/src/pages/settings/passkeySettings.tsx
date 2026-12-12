import { useTranslate } from "@refinedev/core";
import { useQuery } from "@tanstack/react-query";
import { Button, Form, Input, Popconfirm, Space, Typography } from "antd";
import { useState } from "react";
import {
  canUsePasskeys,
  deletePasskey,
  listPasskeys,
  registerPasskey,
  renamePasskey,
  type Passkey,
} from "../../utils/passkeys";

export function PasskeySettings() {
  const t = useTranslate();
  const query = useQuery({ queryKey: ["auth", "passkeys"], queryFn: listPasskeys });
  const [label, setLabel] = useState("");
  const [editing, setEditing] = useState<Passkey | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function change(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
      await query.refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={t("auth.passkeys.title")} style={{ marginBottom: 24 }}>
      <Typography.Title level={4}>{t("auth.passkeys.title")}</Typography.Title>
      {query.data?.length === 0 && <Typography.Paragraph>{t("auth.passkeys.empty")}</Typography.Paragraph>}
      {query.data && query.data.length > 0 && (
        <ul>
          {query.data.map((key) => (
            <li key={key.id} style={{ marginBottom: 12 }}>
              <Space direction="vertical" size={4}>
                <strong>{key.label}</strong>
                <Typography.Text type="secondary">
                  {t("auth.passkeys.created")}: {new Date(key.created).toLocaleDateString()} ·{" "}
                  {t("auth.passkeys.last_used")}:{" "}
                  {key.last_used ? new Date(key.last_used).toLocaleDateString() : t("auth.passkeys.never")}
                </Typography.Text>
                {editing?.id === key.id ? (
                  <Space wrap>
                    <Input
                      aria-label={t("auth.passkeys.new_name")}
                      value={editing.label}
                      maxLength={80}
                      disabled={busy}
                      onChange={(e) => setEditing({ ...key, label: e.target.value })}
                    />
                    <Button
                      disabled={busy || !editing.label.trim()}
                      onClick={() =>
                        change(async () => {
                          await renamePasskey(key.id, editing.label.trim());
                          setEditing(null);
                        })
                      }
                    >
                      {t("buttons.save")}
                    </Button>
                    <Button disabled={busy} onClick={() => setEditing(null)}>
                      {t("buttons.cancel")}
                    </Button>
                  </Space>
                ) : (
                  <Space wrap>
                    <Button disabled={busy} onClick={() => setEditing(key)}>
                      {t("auth.passkeys.rename")}
                    </Button>
                    <Popconfirm
                      title={t("auth.passkeys.delete_confirm")}
                      description={key.label}
                      okText={t("buttons.delete")}
                      cancelText={t("buttons.cancel")}
                      onConfirm={() => change(() => deletePasskey(key.id))}
                    >
                      <Button disabled={busy} danger>
                        {t("buttons.delete")}
                      </Button>
                    </Popconfirm>
                  </Space>
                )}
              </Space>
            </li>
          ))}
        </ul>
      )}
      {canUsePasskeys() && (
        <Form
          onFinish={() =>
            change(async () => {
              await registerPasskey(label.trim());
              setLabel("");
            })
          }
        >
          <Space wrap>
            <Input
              aria-label={t("auth.passkeys.name")}
              placeholder={t("auth.passkeys.name")}
              maxLength={80}
              value={label}
              disabled={busy}
              onChange={(e) => setLabel(e.target.value)}
            />
            <Button htmlType="submit" disabled={busy || !label.trim()}>
              {t("auth.passkeys.add")}
            </Button>
          </Space>
        </Form>
      )}
      {(error || query.error) && (
        <Typography.Text role="alert" type="danger">
          {error || query.error?.message}
        </Typography.Text>
      )}
    </section>
  );
}
