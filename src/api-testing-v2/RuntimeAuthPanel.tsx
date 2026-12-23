import { DeleteOutlined, LockOutlined, PlusOutlined } from "@ant-design/icons";
import { Button, Flex, Input, Select, Space, Tag, Typography } from "antd";
import {
  FORBIDDEN_RUNTIME_VAR_NAMES,
  VALID_RUNTIME_VAR_NAME_RE,
  createClientRowId,
  validateRuntimeAuthDraft,
  type RuntimeAuthDraft,
  type RuntimeAuthVariableEntry,
} from "./types";

const { Text } = Typography;

interface RuntimeAuthPanelProps {
  value: RuntimeAuthDraft;
  onChange: (next: RuntimeAuthDraft) => void;
  compact?: boolean;
  hideVariables?: boolean;
}

export default function RuntimeAuthPanel({
  value,
  onChange,
  compact,
  hideVariables,
}: RuntimeAuthPanelProps) {
  const runtimeVars = hideVariables ? [] : (value.variables ?? []);
  const validationError = hideVariables ? null : validateRuntimeAuthDraft(value);

  const keyCounts = new Map<string, number>();
  for (const item of runtimeVars) {
    const trimmed = item.key.trim();
    if (trimmed) {
      keyCounts.set(trimmed, (keyCounts.get(trimmed) ?? 0) + 1);
    }
  }

  function updateVar(id: string, patch: Partial<RuntimeAuthVariableEntry>) {
    onChange({
      ...value,
      variables: (value.variables ?? []).map((item) => (item.id === id ? { ...item, ...patch } : item)),
    });
  }

  function addVar() {
    const existing = value.variables ?? [];
    onChange({
      ...value,
      variables: [
        ...existing,
        { id: createClientRowId("rtvar"), key: existing.length === 0 ? "app_secret" : "", value: "" },
      ],
    });
  }

  function removeVar(id: string) {
    onChange({
      ...value,
      variables: (value.variables ?? []).filter((item) => item.id !== id),
    });
  }

  return (
    <div className={`api-v2-auth-box${compact ? " api-v2-auth-box--compact" : ""}`}>
      <Flex justify="space-between" align="center" gap={8} wrap style={{ marginBottom: 8 }}>
        <Space size={6} wrap>
          <LockOutlined style={{ color: "var(--tm-text-secondary)" }} />
          <Text strong style={{ fontSize: 12.5 }}>
            {hideVariables ? "运行时临时鉴权" : "运行时临时鉴权与签名密钥"}
          </Text>
          <Tag color="default" style={{ margin: 0, fontSize: 11 }}>仅内存单次生效，不落盘</Tag>
        </Space>
        <Space size={6}>
          <Select<RuntimeAuthDraft["type"]>
            size="small"
            aria-label="运行时鉴权类型"
            value={value.type}
            style={{ width: 148 }}
            onChange={(type) => onChange({ ...value, type })}
            options={[
              { value: "none", label: "无额外请求头鉴权" },
              { value: "bearer", label: "Bearer Token" },
              { value: "basic", label: "Basic Auth" },
              { value: "api_key", label: "API Key Header" },
            ]}
          />
          {!hideVariables && (
            <Button size="small" icon={<PlusOutlined />} onClick={addVar}>
              临时变量
            </Button>
          )}
        </Space>
      </Flex>

      {value.type === "bearer" && (
        <Input.Password
          size="small"
          placeholder="输入临时 Bearer Token（不写入数据库）"
          value={value.token}
          onChange={(e) => onChange({ ...value, token: e.target.value })}
          autoComplete="off"
        />
      )}

      {value.type === "basic" && (
        <Flex gap={8} wrap>
          <Input
            size="small"
            placeholder="用户名"
            value={value.username}
            onChange={(e) => onChange({ ...value, username: e.target.value })}
            style={{ flex: "1 1 160px" }}
            autoComplete="off"
          />
          <Input.Password
            size="small"
            placeholder="密码"
            value={value.password}
            onChange={(e) => onChange({ ...value, password: e.target.value })}
            style={{ flex: "1 1 160px" }}
            autoComplete="off"
          />
        </Flex>
      )}

      {value.type === "api_key" && (
        <Flex gap={8} wrap>
          <Input
            size="small"
            placeholder="Header 名称（如 X-API-Key）"
            value={value.headerName}
            onChange={(e) => onChange({ ...value, headerName: e.target.value })}
            style={{ flex: "1 1 160px" }}
            autoComplete="off"
          />
          <Input.Password
            size="small"
            placeholder="Header 值"
            value={value.headerValue}
            onChange={(e) => onChange({ ...value, headerValue: e.target.value })}
            style={{ flex: "1 1 200px" }}
            autoComplete="off"
          />
        </Flex>
      )}

      {!hideVariables && runtimeVars.length > 0 && (
        <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 8 }}>
          <Text type="secondary" style={{ fontSize: 11.5 }}>
            临时运行时变量（供 <Text code>{`\${hmac_sha256(concat(order_id, ':', ts), app_secret)}`}</Text> 等签名函数读取，运行记录中自动脱敏）：
          </Text>
          {runtimeVars.map((item) => {
            const trimmedKey = item.key.trim();
            const isKeyError =
              (trimmedKey === "" && item.value.length > 0) ||
              (trimmedKey !== "" &&
                (!VALID_RUNTIME_VAR_NAME_RE.test(trimmedKey) ||
                  FORBIDDEN_RUNTIME_VAR_NAMES.has(trimmedKey) ||
                  (keyCounts.get(trimmedKey) ?? 0) > 1));
            const isValueError = trimmedKey !== "" && item.value.length === 0;
            return (
              <Flex key={item.id} gap={6} align="center">
                <Input
                  size="small"
                  className="mono-text"
                  status={isKeyError ? "error" : undefined}
                  style={{ width: 160 }}
                  placeholder="变量名（如 app_secret）"
                  value={item.key}
                  onChange={(e) => updateVar(item.id, { key: e.target.value })}
                  autoComplete="off"
                />
                <Input.Password
                  size="small"
                  className="mono-text"
                  status={isValueError ? "error" : undefined}
                  style={{ flex: 1 }}
                  placeholder="敏感密钥/临时值（仅内存运行，不落库）"
                  value={item.value}
                  onChange={(e) => updateVar(item.id, { value: e.target.value })}
                  autoComplete="off"
                />
                <Button
                  size="small"
                  type="text"
                  danger
                  icon={<DeleteOutlined />}
                  onClick={() => removeVar(item.id)}
                />
              </Flex>
            );
          })}
          {validationError && (
            <Text type="danger" style={{ fontSize: 11.5 }}>
              {validationError}
            </Text>
          )}
        </Space>
      )}
    </div>
  );
}
