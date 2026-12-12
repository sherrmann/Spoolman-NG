import { useTranslate } from "@refinedev/core";
import { Button, Checkbox, Form, Input, message } from "antd";
import { useEffect } from "react";
import { useCurrentUser } from "../../utils/auth";
import {
  parseBooleanSettingValue,
  parseStringSettingValue,
  useGetSettings,
  useSetSetting,
} from "../../utils/querySettings";

export function GeneralSettings() {
  const settings = useGetSettings();
  const currentUser = useCurrentUser();
  const canManageLinks = currentUser.data?.role === "admin" && !!settings.data?.purchase_links_enabled;
  const setLinksEnabled = useSetSetting<boolean>("purchase_links_enabled");
  const setRegions = useSetSetting<string[]>("purchase_regions");
  const setBaseUrl = useSetSetting("base_url");
  const setCurrency = useSetSetting("currency");
  const setRoundPrices = useSetSetting("round_prices");
  const setUnitScaling = useSetSetting("unit_scaling");
  const [form] = Form.useForm();
  const [messageApi, contextHolder] = message.useMessage();
  const t = useTranslate();

  // Set initial form values
  useEffect(() => {
    if (settings.data) {
      form.setFieldsValue({
        currency: JSON.parse(settings.data.currency.value),
        purchase_links_enabled: parseBooleanSettingValue(settings.data.purchase_links_enabled?.value, true),
        purchase_regions: JSON.parse(settings.data.purchase_regions?.value ?? "[]").join(", "),
        base_url: parseStringSettingValue(settings.data.base_url.value),
        round_prices: JSON.parse(settings.data.round_prices.value),
        unit_scaling: JSON.parse(settings.data.unit_scaling.value),
      });
    }
  }, [settings.data, form]);

  const onFinish = async (values: {
    currency: string;
    base_url: string;
    round_prices: boolean;
    unit_scaling: boolean;
    purchase_links_enabled: boolean;
    purchase_regions: string;
  }) => {
    const data = settings.data;
    if (!data) return;
    const updates = [];
    if (data.currency.value !== JSON.stringify(values.currency)) updates.push(setCurrency.mutateAsync(values.currency));
    if (data.base_url.value !== JSON.stringify(values.base_url)) updates.push(setBaseUrl.mutateAsync(values.base_url));
    if (data.round_prices.value !== JSON.stringify(values.round_prices))
      updates.push(setRoundPrices.mutateAsync(values.round_prices));
    if (data.unit_scaling.value !== JSON.stringify(values.unit_scaling))
      updates.push(setUnitScaling.mutateAsync(values.unit_scaling));

    if (canManageLinks) {
      if (parseBooleanSettingValue(data.purchase_links_enabled.value, true) !== values.purchase_links_enabled) {
        updates.push(setLinksEnabled.mutateAsync(values.purchase_links_enabled));
      }
      if (values.purchase_regions !== JSON.parse(data.purchase_regions.value).join(", ")) {
        const regions = [
          ...new Set(
            values.purchase_regions
              .split(",")
              .map((label) => label.trim().toUpperCase())
              .filter(Boolean),
          ),
        ];
        updates.push(setRegions.mutateAsync(regions));
      }
    }

    // Refresh the aggregate cache too, so a second save compares against the latest values.
    if (!updates.length) return;
    const results = await Promise.allSettled(updates);
    await settings.refetch();
    const failure = results.find((result) => result.status === "rejected");
    if (failure) messageApi.error(String(failure.reason));
    else messageApi.success(t("notifications.saveSuccessful"));
  };

  return (
    <>
      <Form
        form={form}
        labelCol={{ span: 8 }}
        wrapperCol={{ span: 16 }}
        initialValues={{
          currency: settings.data?.currency.value,
          round_prices: settings.data?.round_prices.value,
          base_url: settings.data?.base_url.value,
          unit_scaling: settings.data?.unit_scaling.value,
        }}
        onFinish={onFinish}
      >
        <Form.Item
          label={t("settings.general.currency.label")}
          name="currency"
          rules={[
            {
              required: true,
            },
            {
              pattern: /^[A-Z]{3}$/,
            },
          ]}
        >
          <Input />
        </Form.Item>

        <Form.Item
          label={t("settings.general.base_url.label")}
          tooltip={t("settings.general.base_url.tooltip")}
          name="base_url"
          rules={[
            {
              required: false,
            },
            {
              pattern: /^https?:\/\/.+(?<!\/)$/,
            },
          ]}
        >
          <Input placeholder="https://example.com:8000" />
        </Form.Item>

        <Form.Item
          label={t("settings.general.round_prices.label")}
          tooltip={t("settings.general.round_prices.tooltip")}
          name="round_prices"
          valuePropName="checked"
        >
          <Checkbox />
        </Form.Item>

        <Form.Item
          label={t("settings.general.unit_scaling.label")}
          tooltip={t("settings.general.unit_scaling.tooltip")}
          name="unit_scaling"
          valuePropName="checked"
        >
          <Checkbox />
        </Form.Item>

        {canManageLinks && (
          <>
            <Form.Item
              label={t("purchase_options.enabled_label")}
              name="purchase_links_enabled"
              extra={t("purchase_options.enabled_help")}
              valuePropName="checked"
            >
              <Checkbox />
            </Form.Item>
            <Form.Item
              label={t("purchase_options.regions_label")}
              name="purchase_regions"
              extra={t("purchase_options.regions_help")}
            >
              <Input placeholder="CH, DE, EU" />
            </Form.Item>
          </>
        )}

        <Form.Item wrapperCol={{ offset: 8, span: 16 }}>
          <Button
            type="primary"
            htmlType="submit"
            loading={
              settings.isFetching ||
              setCurrency.isPending ||
              setBaseUrl.isPending ||
              setRoundPrices.isPending ||
              setUnitScaling.isPending ||
              setLinksEnabled.isPending ||
              setRegions.isPending
            }
          >
            {t("buttons.save")}
          </Button>
        </Form.Item>
      </Form>
      {contextHolder}
    </>
  );
}
