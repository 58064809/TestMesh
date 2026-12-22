import { CheckCircleOutlined, LockOutlined, MailOutlined, SmileOutlined, UserOutlined } from "@ant-design/icons";
import { Alert, Button, Card, Flex, Form, Input, Spin, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AuthActionsContext, AuthContext, type SessionUser } from "./auth-context";

const { Paragraph, Text, Title } = Typography;

type RegistrationPolicy = {
  registrationEnabled: boolean;
  registrationApprovalRequired: boolean;
  defaultNewUserRole: string;
};

async function read<T>(response: Response): Promise<T> {
  const payload = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(payload.error ?? `请求失败（HTTP ${response.status}）`);
  return payload;
}

export default function AuthGate({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>();
  const [policy, setPolicy] = useState<RegistrationPolicy>({
    registrationEnabled: true,
    registrationApprovalRequired: true,
    defaultNewUserRole: "viewer",
  });
  const [mode, setMode] = useState<"login" | "register">("login");
  const [pendingMessage, setPendingMessage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const refreshSession = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/session", { cache: "no-store" });
      if (!response.ok) {
        setUser(null);
        return;
      }
      const session = await read<{ user: SessionUser }>(response);
      setUser(session.user ?? null);
    } catch {
      setUser(null);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([
      fetch("/api/auth/session", { cache: "no-store" })
        .then(async (response) => response.ok ? read<{ user: SessionUser }>(response) : null)
        .catch(() => null),
      fetch("/api/auth/registration-policy", { cache: "no-store" })
        .then(async (response) => response.ok ? read<RegistrationPolicy>(response) : null)
        .catch(() => null),
    ]).then(([session, regPolicy]) => {
      if (!active) return;
      setUser(session?.user ?? null);
      if (regPolicy) setPolicy(regPolicy);
    });
    return () => { active = false; };
  }, []);

  async function login(values: { username: string; password: string }) {
    setLoading(true);
    setError("");
    try {
      const session = await read<{ user: SessionUser }>(await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      }));
      setUser(session.user);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "登录失败");
    } finally {
      setLoading(false);
    }
  }

  async function register(values: { username: string; displayName: string; email?: string; password: string }) {
    setLoading(true);
    setError("");
    try {
      const result = await read<{ user: SessionUser; requiresApproval: boolean; message?: string }>(
        await fetch("/api/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: values.username,
            displayName: values.displayName,
            email: values.email ?? "",
            password: values.password,
          }),
        }),
      );
      if (result.requiresApproval) {
        setPendingMessage(result.message ?? "注册申请已提交，等待管理员审核通过后即可登录。");
      } else {
        setUser(result.user);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "注册失败");
    } finally {
      setLoading(false);
    }
  }

  const logout = useCallback(async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    setUser(null);
    setMode("login");
    setPendingMessage("");
    setError("");
    void fetch("/api/auth/registration-policy", { cache: "no-store" })
      .then(async (response) => response.ok ? read<RegistrationPolicy>(response) : null)
      .then((regPolicy) => { if (regPolicy) setPolicy(regPolicy); })
      .catch(() => {});
  }, []);

  const authActions = useMemo(() => ({ logout, refreshSession }), [logout, refreshSession]);

  if (user === undefined) {
    return (
      <Flex align="center" justify="center" className="auth-loading-shell">
        <Spin size="large" />
      </Flex>
    );
  }

  if (!user) {
    return (
      <div className="auth-login-shell">
        <Card className="auth-login-card">
          <div className="auth-login-brand">
            <div className="vercel-mark auth-login-mark" aria-hidden="true">
              <svg width="20" height="18" viewBox="0 0 76 65" fill="currentColor"><path d="M37.5274 0L75.0548 65H0L37.5274 0Z" /></svg>
            </div>
            <Title level={3} className="auth-login-title">
              {mode === "login" ? "登录 TestMesh" : "注册 TestMesh 账号"}
            </Title>
            <Text type="secondary" className="auth-login-subtitle">
              AI 质量工程工作台 · {mode === "login" ? "审批身份由会话确定" : policy.registrationApprovalRequired ? "提交后由管理员审核并分配项目" : "注册后自动激活进入工作台"}
            </Text>
          </div>

          {policy.registrationEnabled && !pendingMessage && (
            <div className="auth-mode-tabs" role="tablist" aria-label="登录或注册">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "login"}
                className={`auth-mode-tab ${mode === "login" ? "is-active" : ""}`}
                onClick={() => { setMode("login"); setError(""); }}
              >
                账号登录
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "register"}
                className={`auth-mode-tab ${mode === "register" ? "is-active" : ""}`}
                onClick={() => { setMode("register"); setError(""); }}
              >
                自助注册
              </button>
            </div>
          )}

          {error && <Alert type="error" showIcon message={error} className="auth-login-error" />}

          {pendingMessage ? (
            <div className="auth-pending-state">
              <CheckCircleOutlined className="auth-pending-icon" />
              <Title level={5} style={{ margin: "10px 0 6px" }}>申请已提交</Title>
              <Paragraph type="secondary" style={{ marginBottom: 20 }}>
                {pendingMessage}
              </Paragraph>
              <Button
                type="primary"
                size="large"
                block
                onClick={() => { setPendingMessage(""); setMode("login"); setError(""); }}
              >
                返回登录
              </Button>
            </div>
          ) : mode === "login" ? (
            <Form layout="vertical" onFinish={(values) => void login(values)} className="auth-login-form" requiredMark={false}>
              <Form.Item name="username" label="账号" rules={[{ required: true, message: "请输入账号" }]}>
                <Input size="large" prefix={<UserOutlined />} placeholder="输入账号" autoComplete="username" />
              </Form.Item>
              <Form.Item name="password" label="密码" rules={[{ required: true, message: "请输入密码" }]}>
                <Input.Password size="large" prefix={<LockOutlined />} placeholder="输入密码" autoComplete="current-password" />
              </Form.Item>
              <Button htmlType="submit" type="primary" size="large" block loading={loading}>
                继续进入工作台
              </Button>
            </Form>
          ) : (
            <Form layout="vertical" onFinish={(values) => void register(values)} className="auth-login-form" requiredMark={false}>
              <Form.Item
                name="username"
                label="账号"
                rules={[
                  { required: true, message: "请输入账号" },
                  { pattern: /^[a-zA-Z0-9._-]{3,64}$/, message: "3-64 位字母、数字或 . _ -" },
                ]}
              >
                <Input size="large" prefix={<UserOutlined />} placeholder="例如 zhangsan" autoComplete="username" />
              </Form.Item>
              <Form.Item
                name="displayName"
                label="显示名称"
                rules={[{ required: true, min: 2, max: 64, message: "请输入 2-64 位姓名或昵称" }]}
              >
                <Input size="large" prefix={<SmileOutlined />} placeholder="用于评审与审批留痕" />
              </Form.Item>
              <Form.Item
                name="email"
                label="邮箱（可选）"
                rules={[{ type: "email", message: "请输入正确的邮箱地址" }]}
              >
                <Input size="large" prefix={<MailOutlined />} placeholder="name@company.com" autoComplete="email" />
              </Form.Item>
              <Form.Item
                name="password"
                label="密码"
                rules={[
                  { required: true, message: "请输入密码" },
                  {
                    validator: (_, value: string) => {
                      if (!value) return Promise.resolve();
                      if (value.length < 8 || !/[A-Za-z]/.test(value) || !/\d/.test(value)) {
                        return Promise.reject(new Error("至少 8 位，且须同时包含字母和数字"));
                      }
                      return Promise.resolve();
                    },
                  },
                ]}
              >
                <Input.Password size="large" prefix={<LockOutlined />} placeholder="至少 8 位，含字母与数字" autoComplete="new-password" />
              </Form.Item>
              <Form.Item
                name="confirmPassword"
                label="确认密码"
                dependencies={["password"]}
                rules={[
                  { required: true, message: "请再次输入密码" },
                  ({ getFieldValue }) => ({
                    validator(_, value: string) {
                      if (!value || getFieldValue("password") === value) return Promise.resolve();
                      return Promise.reject(new Error("两次输入的密码不一致"));
                    },
                  }),
                ]}
              >
                <Input.Password size="large" prefix={<LockOutlined />} placeholder="再次输入密码" autoComplete="new-password" />
              </Form.Item>
              <Button htmlType="submit" type="primary" size="large" block loading={loading}>
                {policy.registrationApprovalRequired ? "提交注册申请" : "注册并进入工作台"}
              </Button>
            </Form>
          )}

          <div className="auth-login-footer">
            企业内网独立部署 · PostgreSQL 会话鉴权
          </div>
        </Card>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={user}>
      <AuthActionsContext.Provider value={authActions}>
        {children}
      </AuthActionsContext.Provider>
    </AuthContext.Provider>
  );
}
