import { CloudServerOutlined, CodeOutlined, DatabaseOutlined, DeleteOutlined, EditOutlined, LoadingOutlined, PlusOutlined, RobotOutlined, SafetyCertificateOutlined, TeamOutlined, UploadOutlined } from "@ant-design/icons";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Col,
  Empty,
  Flex,
  Form,
  Input,
  List,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
  Upload,
  type UploadFile,
} from "antd";
import TextArea from "antd/es/input/TextArea";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ProjectEnvironmentRecord,
  ProjectKnowledgeAuthority,
  ProjectMemberRecord,
  ProjectMemberRole,
  ProjectModelOverride,
  ProjectRecord,
  ReasoningEffort,
} from "./types";
import { useSessionUser } from "./auth-context";
import { inferKnowledgeRoleFromFilename } from "./knowledge-role";

const { Text, Title, Paragraph } = Typography;

type ProjectForm = { name: string; code: string; description: string };
type EnvironmentForm = { name: string; baseUrl: string; headersText: string; variablesText: string };
type AutomationForm = { defaultApiEnvironmentId: string; defaultUiEnvironmentId: string; uiRepositoryPath: string };
type KnowledgeBindingForm = { documentId: string; role: "openapi" | "agent_contract" | "business_rules" | "test_data" | "historical_requirement" | "historical_defect" | "glossary" | "policy"; boundBy: string };
type KnowledgeDocument = { id: string; filename: string; status: "processing" | "indexed" | "failed"; chunkCount: number; sha256: string; error?: string; bindingCount?: number };
type AsyncBatchTrackItem = {
  projectId: string;
  documentId: string;
  filename: string;
  role: KnowledgeBindingForm["role"];
  reused?: boolean;
};
type KnowledgeBinding = KnowledgeBindingForm & { id: string; projectId: string; filename: string; documentStatus: string; chunkCount: number; sha256: string; alwaysIncludeFullText: boolean; createdAt: string; authority: ProjectKnowledgeAuthority | null; authorityStatus: "reference" | "active" | "scheduled" | "expired" };
type AuthorityForm = Omit<ProjectKnowledgeAuthority, "approvedBy" | "approvedAt">;
const authorityLabels = { reference: "参考资料", active: "正式依据 · 生效中", scheduled: "正式依据 · 未生效", expired: "正式依据 · 已失效" };

const MODEL_PRESETS = ["gpt-6.2-sol", "gemini-4-neon", "gemini-4-argon", "gemini-3.8-flash"] as const;

const knowledgeRoleLabels: Record<KnowledgeBindingForm["role"], string> = {
  openapi: "OpenAPI 接口契约", agent_contract: "Agent 会话与 Trace 契约",
  business_rules: "业务规则", test_data: "测试数据说明",
  historical_requirement: "历史获批需求", historical_defect: "历史缺陷/事故",
  glossary: "领域术语表", policy: "企业政策/合规规则",
};

function headersToText(headers: Array<{ name: string; value: string }>): string {
  return headers.map((header) => `${header.name}: ${header.value}`).join("\n");
}

function parseHeaders(value: string): Array<{ name: string; value: string }> {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const separator = line.indexOf(":");
    if (separator <= 0) throw new Error(`Header 格式错误：${line}`);
    return { name: line.slice(0, separator).trim(), value: line.slice(separator + 1).trim() };
  });
}

function variablesToText(variables: Array<{ name: string; value: string }>): string {
  return variables.map((variable) => `${variable.name}=${variable.value}`).join("\n");
}

function parseVariables(value: string): Array<{ name: string; value: string }> {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const separator = line.indexOf("=");
    if (separator <= 0) throw new Error(`公共变量格式错误：${line}`);
    return { name: line.slice(0, separator).trim(), value: line.slice(separator + 1) };
  });
}

const projectMemberRoleLabels: Record<ProjectMemberRole, string> = {
  owner: "项目负责人",
  product_owner: "产品负责人",
  approver: "审批人",
  tester: "测试工程师",
  viewer: "只读成员",
};

type UserDirectoryEntry = { id: string; username: string; displayName: string; email: string; role: string };

export default function ProjectConfig({
  initialProjectId,
  systemDefaultModel = "gpt-6.2-sol",
  onProjectsChanged,
}: {
  initialProjectId?: string;
  systemDefaultModel?: string;
  onProjectsChanged?: () => void;
} = {}) {
  const { message } = AntdApp.useApp();
  const user = useSessionUser();
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState(initialProjectId ?? "");
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [environmentModalOpen, setEnvironmentModalOpen] = useState(false);
  const [automationModalOpen, setAutomationModalOpen] = useState(false);
  const [modelOverrideModalOpen, setModelOverrideModalOpen] = useState(false);
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [projectMembers, setProjectMembers] = useState<ProjectMemberRecord[]>([]);
  const [userDirectory, setUserDirectory] = useState<UserDirectoryEntry[]>([]);
  const [knowledgeModalOpen, setKnowledgeModalOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [uploadFiles, setUploadFiles] = useState<UploadFile[]>([]);
  const [uploadRole, setUploadRole] = useState<KnowledgeBindingForm["role"]>("business_rules");
  const [perFileRoles, setPerFileRoles] = useState<Record<string, KnowledgeBindingForm["role"]>>({});
  const [trackedAsyncJobs, setTrackedAsyncJobs] = useState<AsyncBatchTrackItem[]>([]);
  const [batchUploadErrors, setBatchUploadErrors] = useState<Array<{ filename: string; error: string }>>([]);
  const [indexing, setIndexing] = useState(false);
  const [updatingBindingId, setUpdatingBindingId] = useState<string>();
  const [deletingDocument, setDeletingDocument] = useState<string>();
  const [knowledgeDocuments, setKnowledgeDocuments] = useState<KnowledgeDocument[]>([]);
  const [knowledgeBindings, setKnowledgeBindings] = useState<KnowledgeBinding[]>([]);
  const [authorityBinding, setAuthorityBinding] = useState<KnowledgeBinding>();
  const [editingProject, setEditingProject] = useState<ProjectRecord>();
  const [editingEnvironment, setEditingEnvironment] = useState<ProjectEnvironmentRecord>();
  const [loading, setLoading] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [projectForm] = Form.useForm<ProjectForm>();
  const [environmentForm] = Form.useForm<EnvironmentForm>();
  const [automationForm] = Form.useForm<AutomationForm>();
  const [modelOverrideForm] = Form.useForm<{
    enabled: boolean;
    defaultModel?: string;
    stage1ReasoningEffort?: ReasoningEffort;
    stage2ReasoningEffort?: ReasoningEffort;
  }>();
  const [memberForm] = Form.useForm<{ userId: string; role: ProjectMemberRole }>();
  const [knowledgeForm] = Form.useForm<KnowledgeBindingForm>();
  const [authorityForm] = Form.useForm<AuthorityForm>();

  const selectedProject = useMemo(
    () => projects.find((project) => project.id === selectedProjectId),
    [projects, selectedProjectId],
  );
  const currentProjectRole = selectedProject?.currentUserRole ?? (user?.role === "admin" ? "admin" : undefined);
  const canCreateProject = Boolean(user && user.role !== "viewer");
  const canManageProject = Boolean(user && (user.role === "admin" || currentProjectRole === "owner" || currentProjectRole === "product_owner"));
  const canManageMembers = Boolean(user && (user.role === "admin" || currentProjectRole === "owner"));
  const canWriteKnowledge = Boolean(user && (user.role === "admin" || (currentProjectRole !== undefined && currentProjectRole !== "viewer")));
  const canApproveKnowledge = Boolean(user && (user.role === "admin" || ["owner", "product_owner", "approver"].includes(currentProjectRole ?? "")));

  const refresh = useCallback(async (preferredProjectId?: string) => {
    const response = await fetch("/api/projects", { cache: "no-store" });
    const body = (await response.json()) as ProjectRecord[] | { error?: string };
    if (!response.ok) throw new Error("error" in body ? body.error ?? "项目配置加载失败" : "项目配置加载失败");
    const next = body as ProjectRecord[];
    setProjects(next);
    setSelectedProjectId((current) => {
      const preferred = preferredProjectId || current || initialProjectId || "";
      return next.some((item) => item.id === preferred) ? preferred : next[0]?.id ?? "";
    });
  }, [initialProjectId]);

  const refreshProjectMembers = useCallback(async (projectId: string) => {
    if (!projectId) {
      setProjectMembers([]);
      return;
    }
    try {
      const response = await fetch(`/api/projects/${projectId}/members`, { cache: "no-store" });
      if (!response.ok) return;
      const body = (await response.json()) as ProjectMemberRecord[];
      setProjectMembers(body);
    } catch {
      // ignore non-fatal member load error
    }
  }, []);

  useEffect(() => {
    if (!selectedProjectId) return;
    let active = true;
    void Promise.all([
      fetch(`/api/projects/${selectedProjectId}/members`, { cache: "no-store" })
        .then(async (r) => r.ok ? (await r.json()) as ProjectMemberRecord[] : [])
        .catch(() => []),
      fetch("/api/users/directory", { cache: "no-store" })
        .then(async (r) => r.ok ? (await r.json()) as UserDirectoryEntry[] : [])
        .catch(() => []),
    ]).then(([members, directory]) => {
      if (!active) return;
      setProjectMembers(members);
      setUserDirectory(directory);
    });
    return () => { active = false; };
  }, [selectedProjectId]);

  useEffect(() => {
    void fetch("/api/projects", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error(`项目配置加载失败（HTTP ${response.status}）`);
        return (await response.json()) as ProjectRecord[];
      })
      .then((next) => {
        setProjects(next);
        setSelectedProjectId((current) => {
          const preferred = current || initialProjectId || "";
          return next.some((item) => item.id === preferred) ? preferred : next[0]?.id ?? "";
        });
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : "项目配置加载失败"))
      .finally(() => setInitialLoading(false));
  }, [initialProjectId]);

  const refreshKnowledgeState = useCallback(async (projectId: string) => {
    const [documents, bindings] = await Promise.all([
      fetch("/api/knowledge-documents", { cache: "no-store" }).then(async (response) => {
        if (!response.ok) throw new Error("知识文档列表加载失败");
        return response.json() as Promise<KnowledgeDocument[]>;
      }),
      fetch(`/api/projects/${projectId}/knowledge-bindings`, { cache: "no-store" }).then(async (response) => {
        const body = await response.json() as KnowledgeBinding[] | { error?: string };
        if (!response.ok) throw new Error("error" in body ? body.error ?? "知识绑定加载失败" : "知识绑定加载失败");
        return body as KnowledgeBinding[];
      }),
    ]);
    setKnowledgeDocuments(documents);
    setKnowledgeBindings(bindings);
  }, []);

  useEffect(() => {
    if (!selectedProjectId) return;
    let active = true;
    void Promise.all([
      fetch("/api/knowledge-documents", { cache: "no-store" }).then(async (response) => {
        if (!response.ok) throw new Error("知识文档列表加载失败");
        return response.json() as Promise<KnowledgeDocument[]>;
      }),
      fetch(`/api/projects/${selectedProjectId}/knowledge-bindings`, { cache: "no-store" }).then(async (response) => {
        const body = await response.json() as KnowledgeBinding[] | { error?: string };
        if (!response.ok) throw new Error("error" in body ? body.error ?? "知识绑定加载失败" : "知识绑定加载失败");
        return body as KnowledgeBinding[];
      }),
    ]).then(([documents, bindings]) => {
      if (active) { setKnowledgeDocuments(documents); setKnowledgeBindings(bindings); }
    }).catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : "知识绑定加载失败"); });
    return () => { active = false; };
  }, [selectedProjectId]);

  const knowledgeDocsById = useMemo(
    () => new Map(knowledgeDocuments.map((doc) => [doc.id, doc])),
    [knowledgeDocuments],
  );

  const visibleAsyncTasks = useMemo(() => {
    const currentTracked = trackedAsyncJobs.filter((job) => job.projectId === selectedProjectId);
    const seenIds = new Set(currentTracked.map((job) => job.documentId));
    const liveProcessing = knowledgeDocuments
      .filter((doc) => doc.status === "processing" && !seenIds.has(doc.id))
      .map((doc) => ({
        documentId: doc.id,
        filename: doc.filename,
        roleLabel: "后台索引任务",
        status: doc.status,
        chunkCount: doc.chunkCount,
        error: doc.error,
        reused: false,
      }));
    const trackedRows = currentTracked.map((job) => {
      const liveDoc = knowledgeDocsById.get(job.documentId);
      return {
        documentId: job.documentId,
        filename: liveDoc?.filename ?? job.filename,
        roleLabel: knowledgeRoleLabels[job.role],
        status: liveDoc?.status ?? (job.reused ? "indexed" : "processing"),
        chunkCount: liveDoc?.chunkCount ?? 0,
        error: liveDoc?.error ?? "",
        reused: Boolean(job.reused),
      };
    });
    return [...trackedRows, ...liveProcessing];
  }, [trackedAsyncJobs, selectedProjectId, knowledgeDocuments, knowledgeDocsById]);

  const hasProcessingKnowledge = useMemo(
    () => visibleAsyncTasks.some((item) => item.status === "processing"),
    [visibleAsyncTasks],
  );

  const fullTextBindingCount = useMemo(
    () => knowledgeBindings.filter((item) => item.authorityStatus === "active" || item.alwaysIncludeFullText).length,
    [knowledgeBindings],
  );
  const ragOnlyBindingCount = Math.max(0, knowledgeBindings.length - fullTextBindingCount);

  useEffect(() => {
    if (!selectedProjectId || !hasProcessingKnowledge) return;
    const timer = window.setInterval(() => {
      void refreshKnowledgeState(selectedProjectId).catch(() => undefined);
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [selectedProjectId, hasProcessingKnowledge, refreshKnowledgeState]);

  async function refreshKnowledgeDocuments() {
    const response = await fetch("/api/knowledge-documents", { cache: "no-store" });
    if (!response.ok) throw new Error("知识文档列表加载失败");
    setKnowledgeDocuments(await response.json() as KnowledgeDocument[]);
  }

  function openKnowledgeBinding(documentId?: string) {
    knowledgeForm.resetFields();
    if (documentId) knowledgeForm.setFieldValue("documentId", documentId);
    setLibraryOpen(false);
    setKnowledgeModalOpen(true);
  }

  async function uploadBatchAsync() {
    if (!selectedProject || !uploadFiles.length || indexing) return;
    const form = new FormData();
    form.append("role", uploadRole);
    let appended = 0;
    for (const item of uploadFiles) {
      const file = item.originFileObj ?? (item instanceof File ? item : undefined);
      if (!file) continue;
      form.append("files", file, item.name);
      form.append("roles", perFileRoles[item.uid] ?? uploadRole);
      appended += 1;
    }
    if (!appended) return;

    setIndexing(true);
    setError(undefined);
    setBatchUploadErrors([]);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(selectedProject.id)}/knowledge-documents/batch`, {
        method: "POST",
        body: form,
      });
      const result = await response.json() as {
        accepted?: Array<{
          documentId: string;
          filename: string;
          role: KnowledgeBindingForm["role"];
          status: "processing" | "indexed" | "failed";
          reused: boolean;
          chunkCount: number;
        }>;
        errors?: Array<{ filename: string; error: string }>;
        error?: string;
      };
      if (!response.ok) {
        if (result.errors?.length) setBatchUploadErrors(result.errors);
        throw new Error(result.error ?? "批量上传失败");
      }
      const accepted = result.accepted ?? [];
      const uploadErrors = result.errors ?? [];
      setBatchUploadErrors(uploadErrors);
      setUploadFiles([]);
      setPerFileRoles({});
      if (accepted.length > 0) {
        setTrackedAsyncJobs((current) => {
          const acceptedIds = new Set(accepted.map((item) => item.documentId));
          return [
            ...accepted.map((item) => ({
              projectId: selectedProject.id,
              documentId: item.documentId,
              filename: item.filename,
              role: item.role,
              reused: item.reused,
            })),
            ...current.filter((existing) => !(existing.projectId === selectedProject.id && acceptedIds.has(existing.documentId))),
          ];
        });
      }
      await refreshKnowledgeState(selectedProject.id);
      const asyncCount = accepted.filter((item) => item.status === "processing").length;
      const reusedCount = accepted.filter((item) => item.reused).length;
      message.success(
        asyncCount > 0
          ? `已接收 ${accepted.length} 份资料：${asyncCount} 份已进入后台异步解析与索引${reusedCount ? `，${reusedCount} 份秒级复用已有索引` : ""}，你可继续其他操作`
          : `已秒级复用 ${reusedCount} 份已有索引并自动加入本项目`,
      );
    } catch (caught) {
      message.error(caught instanceof Error ? caught.message : "知识文档批量上传失败");
      await refreshKnowledgeState(selectedProject.id).catch(() => undefined);
    } finally {
      setIndexing(false);
    }
  }

  async function deleteKnowledgeDocument(documentId: string) {
    setDeletingDocument(documentId);
    try {
      const response = await fetch(`/api/knowledge-documents/${encodeURIComponent(documentId)}`, { method: "DELETE" });
      if (!response.ok) throw new Error((await response.json() as { error?: string }).error ?? "文档删除失败");
      setKnowledgeDocuments((current) => current.filter((item) => item.id !== documentId));
      message.success("已删除知识原文件和检索索引");
    } catch (caught) {
      message.error(caught instanceof Error ? caught.message : "文档删除失败");
      await refreshKnowledgeDocuments().catch(() => undefined);
    } finally { setDeletingDocument(undefined); }
  }

  async function saveKnowledgeBinding() {
    if (!selectedProject) return;
    const values = await knowledgeForm.validateFields().catch(() => undefined);
    if (!values) return;
    setLoading(true); setError(undefined);
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/knowledge-bindings`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...values, boundBy: user?.displayName || user?.username }),
      });
      const body = await response.json() as KnowledgeBinding | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "知识绑定失败" : "知识绑定失败");
      const binding = body as KnowledgeBinding;
      setKnowledgeBindings((current) => [binding, ...current.filter((item) => item.id !== binding.id)]);
      setKnowledgeModalOpen(false); knowledgeForm.resetFields(); message.success("已添加到本项目知识库");
    } catch (caught) { message.error(caught instanceof Error ? caught.message : "知识绑定失败"); }
    finally { setLoading(false); }
  }

  async function saveAuthority(binding: KnowledgeBinding, authority: AuthorityForm | null) {
    setLoading(true);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(binding.projectId)}/knowledge-bindings/${encodeURIComponent(binding.id)}/authority`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ authority, expectedSha256: binding.sha256, expectedApprovedAt: binding.authority?.approvedAt ?? null }),
      });
      const body = await response.json() as KnowledgeBinding & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "正式依据保存失败");
      setKnowledgeBindings((current) => current.map((item) => item.id === binding.id ? body : item));
      setAuthorityBinding(undefined);
      message.success(authority ? "已登记项目正式依据" : "已撤销正式依据确认");
    } catch (caught) { message.error(caught instanceof Error ? caught.message : "正式依据保存失败"); }
    finally { setLoading(false); }
  }

  async function updateKnowledgeBinding(
    bindingId: string,
    patch: { role?: KnowledgeBindingForm["role"]; alwaysIncludeFullText?: boolean },
  ) {
    if (!selectedProject) return;
    setUpdatingBindingId(bindingId);
    setError(undefined);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(selectedProject.id)}/knowledge-bindings/${encodeURIComponent(bindingId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      const body = await response.json() as KnowledgeBinding | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "知识设置更新失败" : "知识设置更新失败");
      const updated = body as KnowledgeBinding;
      setKnowledgeBindings((current) => current.map((item) => item.id === bindingId ? updated : item));
      if (patch.alwaysIncludeFullText !== undefined) {
        message.success(
          patch.alwaysIncludeFullText
            ? `已开启「常驻全文」：${updated.filename} 每次分析自动带入全文（且不重复占 RAG 名额）`
            : `已切换为「按需 RAG」：${updated.filename} 仅在检索命中时召回，更省 Token`,
        );
      } else if (patch.role) {
        message.success(`已将 ${updated.filename} 的用途调整为「${knowledgeRoleLabels[patch.role]}」`);
      }
    } catch (caught) {
      message.error(caught instanceof Error ? caught.message : "知识设置更新失败");
    } finally {
      setUpdatingBindingId(undefined);
    }
  }

  async function removeKnowledgeBinding(bindingId: string) {
    if (!selectedProject) return;
    const response = await fetch(`/api/projects/${selectedProject.id}/knowledge-bindings/${bindingId}`, { method: "DELETE" });
    if (!response.ok) { const body = await response.json() as { error?: string }; setError(body.error ?? "解除绑定失败"); return; }
    setKnowledgeBindings((current) => current.filter((item) => item.id !== bindingId));
    message.success("已从本项目知识库移除；原文档仍保留在全局文档库");
  }

  function openProject(project?: ProjectRecord) {
    setEditingProject(project);
    projectForm.setFieldsValue(project ? { name: project.name, code: project.code, description: project.description } : { name: "", code: "", description: "" });
    setProjectModalOpen(true);
  }

  function openEnvironment(environment?: ProjectEnvironmentRecord) {
    setEditingEnvironment(environment);
    environmentForm.setFieldsValue(environment ? {
      name: environment.name,
      baseUrl: environment.baseUrl,
      headersText: headersToText(environment.headers),
      variablesText: variablesToText(environment.variables),
    } : { name: "", baseUrl: "", headersText: "", variablesText: "" });
    setEnvironmentModalOpen(true);
  }

  async function saveProject() {
    const values = await projectForm.validateFields();
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetch(editingProject ? `/api/projects/${editingProject.id}` : "/api/projects", {
        method: editingProject ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
      const body = (await response.json()) as ProjectRecord | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "项目保存失败" : "项目保存失败");
      const saved = body as ProjectRecord;
      await refresh(saved.id);
      onProjectsChanged?.();
      setProjectModalOpen(false);
      message.success(editingProject ? "项目已更新" : "项目已创建");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "项目保存失败");
    } finally {
      setLoading(false);
    }
  }

  async function saveEnvironment() {
    if (!selectedProject) return;
    const values = await environmentForm.validateFields();
    setLoading(true);
    setError(undefined);
    try {
      const payload = {
        name: values.name,
        baseUrl: values.baseUrl,
        headers: parseHeaders(values.headersText || ""),
        variables: parseVariables(values.variablesText || ""),
      };
      const url = editingEnvironment
        ? `/api/projects/${selectedProject.id}/environments/${editingEnvironment.id}`
        : `/api/projects/${selectedProject.id}/environments`;
      const response = await fetch(url, {
        method: editingEnvironment ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = (await response.json()) as ProjectEnvironmentRecord | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "环境保存失败" : "环境保存失败");
      await refresh(selectedProject.id);
      setEnvironmentModalOpen(false);
      message.success(editingEnvironment ? "环境已更新" : "环境已创建");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "环境保存失败");
    } finally {
      setLoading(false);
    }
  }

  function openAutomation() {
    if (!selectedProject) return;
    automationForm.setFieldsValue({
      defaultApiEnvironmentId: selectedProject.defaultApiEnvironmentId,
      defaultUiEnvironmentId: selectedProject.defaultUiEnvironmentId,
      uiRepositoryPath: selectedProject.uiRepositoryPath,
    });
    setAutomationModalOpen(true);
  }

  async function saveAutomation() {
    if (!selectedProject) return;
    const values = await automationForm.validateFields();
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/automation-config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
      const body = (await response.json()) as ProjectRecord | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "自动化配置保存失败" : "自动化配置保存失败");
      await refresh(selectedProject.id);
      setAutomationModalOpen(false);
      message.success("API / UI 自动化配置已更新");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "自动化配置保存失败");
    } finally {
      setLoading(false);
    }
  }

  function openModelOverride() {
    if (!selectedProject) return;
    const current = selectedProject.modelOverride;
    modelOverrideForm.setFieldsValue({
      enabled: Boolean(current?.enabled),
      defaultModel: current?.defaultModel || systemDefaultModel,
      stage1ReasoningEffort: current?.stage1ReasoningEffort ?? "high",
      stage2ReasoningEffort: current?.stage2ReasoningEffort ?? "low",
    });
    setModelOverrideModalOpen(true);
  }

  async function saveModelOverride() {
    if (!selectedProject) return;
    const values = await modelOverrideForm.validateFields();
    setLoading(true);
    setError(undefined);
    try {
      const payload: ProjectModelOverride | null = values.enabled
        ? {
          enabled: true,
          defaultModel: values.defaultModel?.trim() || systemDefaultModel,
          stage1ReasoningEffort: values.stage1ReasoningEffort ?? "high",
          stage2ReasoningEffort: values.stage2ReasoningEffort ?? "low",
        }
        : { enabled: false };
      const response = await fetch(`/api/projects/${selectedProject.id}/model-override`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelOverride: payload }),
      });
      const body = (await response.json()) as ProjectRecord | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "模型覆盖保存失败" : "模型覆盖保存失败");
      await refresh(selectedProject.id);
      onProjectsChanged?.();
      setModelOverrideModalOpen(false);
      message.success(values.enabled ? "已启用项目专属模型覆盖" : "已恢复继承系统默认模型");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "模型覆盖保存失败");
    } finally {
      setLoading(false);
    }
  }

  async function addProjectMember() {
    if (!selectedProject) return;
    const values = await memberForm.validateFields();
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(values),
      });
      const body = (await response.json()) as ProjectMemberRecord | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "添加项目成员失败" : "添加项目成员失败");
      await refreshProjectMembers(selectedProject.id);
      setMemberModalOpen(false);
      memberForm.resetFields();
      message.success("项目成员已更新");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "添加项目成员失败");
    } finally {
      setLoading(false);
    }
  }

  async function updateMemberRole(member: ProjectMemberRecord, role: ProjectMemberRole) {
    if (!selectedProject) return;
    setLoading(true);
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/members/${member.userId}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role }),
      });
      const body = (await response.json()) as ProjectMemberRecord | { error?: string };
      if (!response.ok) throw new Error("error" in body ? body.error ?? "更新成员角色失败" : "更新成员角色失败");
      await refreshProjectMembers(selectedProject.id);
      message.success(`已调整 ${member.displayName} 为${projectMemberRoleLabels[role]}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "更新成员角色失败");
    } finally {
      setLoading(false);
    }
  }

  async function removeMember(member: ProjectMemberRecord) {
    if (!selectedProject) return;
    setLoading(true);
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/members/${member.userId}`, { method: "DELETE" });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? "移除成员失败");
      }
      await refreshProjectMembers(selectedProject.id);
      message.success(`已将 ${member.displayName} 移出该项目`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "移除成员失败");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="project-config-page">
      <Space direction="vertical" size={16} className="project-config-stack">
        <Alert
          type="info"
          showIcon
          icon={<SafetyCertificateOutlined />}
          message="TestMesh 只保存项目归属与非敏感测试环境信息"
          description="Token、密码、Cookie、API Key 不会保存。当前执行时临时输入；团队部署后可接入 Infisical，复用其项目、环境、版本和审计能力。"
        />
        {error && <Alert type="error" showIcon message="操作未完成" description={error} closable onClose={() => setError(undefined)} />}
        <Row gutter={[16, 16]}>
          <Col xs={24} lg={8}>
            <Card loading={initialLoading} title="项目" extra={canCreateProject ? <Button type="primary" icon={<PlusOutlined />} onClick={() => openProject()}>新建项目</Button> : null}>
              {projects.length === 0 ? (
                <Empty description="当前没有已加入的项目" image={Empty.PRESENTED_IMAGE_SIMPLE}>
                  {canCreateProject && <Button type="primary" onClick={() => openProject()}>创建第一个项目</Button>}
                </Empty>
              ) : (
                <Select
                  className="project-config-select"
                  value={selectedProjectId}
                  disabled={loading || indexing}
                  onChange={setSelectedProjectId}
                  options={projects.map((project) => ({ value: project.id, label: `${project.name} · ${project.code}` }))}
                />
              )}
              {selectedProject && (
                <div className="project-summary">
                  <Flex justify="space-between" align="flex-start" gap={12}>
                    <div>
                      <Title level={4}>{selectedProject.name}</Title>
                      <Space size={6} wrap>
                        <Tag>{selectedProject.code}</Tag>
                        {currentProjectRole && (
                          <Tag color="blue">
                            {currentProjectRole === "admin" ? "全站管理员" : projectMemberRoleLabels[currentProjectRole]}
                          </Tag>
                        )}
                      </Space>
                    </div>
                    {canManageProject && <Button icon={<EditOutlined />} onClick={() => openProject(selectedProject)}>编辑</Button>}
                  </Flex>
                  <Paragraph type="secondary">{selectedProject.description || "暂无项目说明"}</Paragraph>
                  <Text type="secondary">项目 ID：{selectedProject.id}</Text>
                </div>
              )}
            </Card>
          </Col>
          <Col xs={24} lg={16}>
            <Card
              loading={initialLoading}
              title={<Space><CloudServerOutlined />测试环境</Space>}
              extra={canWriteKnowledge ? <Button type="primary" icon={<PlusOutlined />} disabled={!selectedProject} onClick={() => openEnvironment()}>新增环境</Button> : null}
            >
              {!selectedProject || selectedProject.environments.length === 0 ? (
                <Empty description={selectedProject ? "该项目还没有测试环境" : "请先创建项目"} image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                <List
                  dataSource={selectedProject.environments}
                  renderItem={(environment) => (
                    <List.Item actions={canWriteKnowledge ? [<Button key="edit" type="link" icon={<EditOutlined />} onClick={() => openEnvironment(environment)}>编辑</Button>] : []}>
                      <List.Item.Meta
                        title={<Space>{environment.name}<Tag color="blue">非敏感配置</Tag></Space>}
                        description={<Space direction="vertical" size={2}>
                          <Text code>{environment.baseUrl}</Text>
                          <Text type="secondary">{environment.headers.length} 条公共 Header · {environment.variables.length} 个公共变量 · 凭据在运行时临时提供</Text>
                        </Space>}
                      />
                    </List.Item>
                  )}
                />
              )}
            </Card>
          </Col>
        </Row>
        <Row gutter={[16, 16]}>
          <Col xs={24} lg={10}>
            <Card
              title={<Space><RobotOutlined />项目模型与推理覆盖</Space>}
              extra={canManageProject ? <Button icon={<EditOutlined />} disabled={!selectedProject} onClick={openModelOverride}>配置</Button> : null}
            >
              {!selectedProject ? <Empty description="请先选择项目" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                  <div>
                    <Tag color={selectedProject.modelOverride?.enabled ? "purple" : "default"}>
                      {selectedProject.modelOverride?.enabled ? "项目专属覆盖" : "继承系统默认"}
                    </Tag>
                  </div>
                  <Text>
                    当前生效模型：<Text code>{selectedProject.modelOverride?.enabled ? (selectedProject.modelOverride.defaultModel || systemDefaultModel) : systemDefaultModel}</Text>
                  </Text>
                  {selectedProject.modelOverride?.enabled && (
                    <Text type="secondary">
                      深度分析推理：{selectedProject.modelOverride.stage1ReasoningEffort ?? "high"} · 结构化与用例展开：{selectedProject.modelOverride.stage2ReasoningEffort ?? "low"}
                    </Text>
                  )}
                </Space>
              )}
            </Card>
          </Col>
          <Col xs={24} lg={14}>
            <Card
              title={<Space><TeamOutlined />项目成员与权限隔离（{projectMembers.length}）</Space>}
              extra={canManageMembers ? (
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  disabled={!selectedProject}
                  onClick={() => {
                    memberForm.setFieldsValue({ role: "tester" });
                    setMemberModalOpen(true);
                  }}
                >
                  添加成员
                </Button>
              ) : null}
            >
              {!selectedProject ? (
                <Empty description="请先选择项目" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : projectMembers.length === 0 ? (
                <Empty description="尚未配置显式项目成员（全站管理员始终可见）" image={Empty.PRESENTED_IMAGE_SIMPLE} />
              ) : (
                <div className="geist-list-frame">
                  {projectMembers.map((member) => (
                    <div key={member.userId} className="settings-row">
                      <div className="settings-row-main">
                        <div className="geist-row-title">{member.displayName}</div>
                        <div className="geist-row-sub">@{member.username}{member.email ? ` · ${member.email}` : ""}</div>
                      </div>
                      <Space size={8} wrap>
                        {canManageMembers ? (
                          <Select
                            size="small"
                            style={{ width: 132 }}
                            value={member.role}
                            disabled={loading}
                            onChange={(role) => void updateMemberRole(member, role)}
                            options={Object.entries(projectMemberRoleLabels).map(([value, label]) => ({ value, label }))}
                          />
                        ) : (
                          <Tag>{projectMemberRoleLabels[member.role]}</Tag>
                        )}
                        {canManageMembers && (
                          <Popconfirm
                            title={`确认将 ${member.displayName} 移出本项目？`}
                            okText="移出"
                            cancelText="取消"
                            onConfirm={() => void removeMember(member)}
                          >
                            <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                          </Popconfirm>
                        )}
                      </Space>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </Col>
        </Row>
        <Card
          title={<Space><CodeOutlined />API / UI 自动化配置</Space>}
          extra={canWriteKnowledge ? <Button type="primary" icon={<EditOutlined />} disabled={!selectedProject} onClick={openAutomation}>配置</Button> : null}
        >
          {!selectedProject ? <Empty description="请先创建项目" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
            <Row gutter={[16, 16]}>
              <Col xs={24} md={8}>
                <Text type="secondary">API 默认环境</Text>
                <div><Text>{selectedProject.environments.find((item) => item.id === selectedProject.defaultApiEnvironmentId)?.name || "未配置"}</Text></div>
              </Col>
              <Col xs={24} md={8}>
                <Text type="secondary">UI 默认环境</Text>
                <div><Text>{selectedProject.environments.find((item) => item.id === selectedProject.defaultUiEnvironmentId)?.name || "未配置"}</Text></div>
              </Col>
              <Col xs={24} md={8}>
                <Text type="secondary">Playwright 仓库</Text>
                <div><Text code>{selectedProject.uiRepositoryPath || "未配置"}</Text></div>
              </Col>
            </Row>
          )}
        </Card>
        <Card
          title={
            <Space wrap>
              <DatabaseOutlined />
              <span>项目知识库（跨迭代背景资料 · 可选）</span>
              {knowledgeBindings.length > 0 && (
                <Text type="secondary" style={{ fontWeight: 400, fontSize: 13 }}>
                  共 {knowledgeBindings.length} 份 · 常驻全文 {fullTextBindingCount} · 按需 RAG {ragOnlyBindingCount}
                </Text>
              )}
            </Space>
          }
          extra={
            <Button
              disabled={!selectedProject}
              onClick={() => {
                setLibraryOpen(true);
                void refreshKnowledgeDocuments().catch((caught: Error) => message.error(caught.message));
              }}
            >
              复用已有文档库（{knowledgeDocuments.length}）
            </Button>
          }
        >
          <Space direction="vertical" size={14} style={{ width: "100%" }}>
            <Text type="secondary">
              上传时系统会按文件名自动预选用途，默认仅走 <strong>按需 RAG 检索</strong>（省 Token、不重复注入）；仅需对最核心的 1~3 份架构/制度规范开启 <strong>「常驻全文」</strong>。单次分析用的 PRD 请直接去「需求」页上传。
            </Text>
            {fullTextBindingCount > 3 && (
              <Alert
                type="info"
                showIcon
                message={`当前有 ${fullTextBindingCount} 份文档开启了「常驻全文」`}
                description="建议仅保留最核心的 1~3 份规范/契约为常驻全文，其余关闭开关改为「按需 RAG」，可显著降低 Token 成本并避免稀释模型注意力。"
              />
            )}

            {canWriteKnowledge && selectedProject && (
              <div
                style={{
                  border: "1px solid var(--tm-border)",
                  borderRadius: 8,
                  padding: "12px 14px",
                  background: "var(--tm-surface-hover)",
                }}
              >
                <Space direction="vertical" size={10} style={{ width: "100%" }}>
                  <Flex gap={10} align="center" wrap>
                    <Select
                      style={{ width: 200 }}
                      value={uploadRole}
                      disabled={indexing}
                      onChange={setUploadRole}
                      options={Object.entries(knowledgeRoleLabels).map(([value, label]) => ({ value, label }))}
                    />
                    <Upload
                      multiple
                      fileList={uploadFiles}
                      maxCount={20}
                      showUploadList={false}
                      disabled={indexing}
                      accept=".md,.txt,.json,.jsonl,.yaml,.yml,.xml,.pdf,.docx,.odt,.pptx,.xlsx,.ods,.csv,.html,.htm,.png,.jpg,.jpeg,.webp,.tif,.tiff,.bmp"
                      beforeUpload={(file) => {
                        if (file.size > 50 * 1024 * 1024) {
                          message.error(`文件 ${file.name} 超过 50 MB 上限`);
                          return Upload.LIST_IGNORE;
                        }
                        return false;
                      }}
                      onChange={({ fileList }) => {
                        const limited = fileList.slice(0, 20);
                        setUploadFiles(limited);
                        setPerFileRoles((current) => {
                          const next = { ...current };
                          for (const file of limited) {
                            if (!next[file.uid]) {
                              next[file.uid] = inferKnowledgeRoleFromFilename(file.name);
                            }
                          }
                          return next;
                        });
                      }}
                    >
                      <Button icon={<UploadOutlined />} disabled={indexing}>
                        {uploadFiles.length ? `继续添加文件（已选 ${uploadFiles.length} 个）` : "批量选择资料文件（最多 20 个）"}
                      </Button>
                    </Upload>
                    <Button
                      type="primary"
                      loading={indexing}
                      disabled={!uploadFiles.length}
                      onClick={() => void uploadBatchAsync()}
                    >
                      {indexing ? "正在提交入队..." : uploadFiles.length > 1 ? `批量异步上传（${uploadFiles.length} 个）` : "异步上传并加入本项目"}
                    </Button>
                    {uploadFiles.length > 0 && !indexing && (
                      <Button type="text" size="small" onClick={() => { setUploadFiles([]); setPerFileRoles({}); }}>
                        清空已选
                      </Button>
                    )}
                  </Flex>

                  {uploadFiles.length > 0 && (
                    <div className="geist-list-frame">
                      {uploadFiles.map((file) => (
                        <div key={file.uid} className="settings-row" style={{ padding: "8px 12px" }}>
                          <div className="settings-row-main">
                            <div className="geist-row-title" style={{ fontSize: 13 }}>{file.name}</div>
                            <div className="geist-row-sub">
                              {file.size ? `${(file.size / 1024).toFixed(1)} KB` : "待上传"}
                            </div>
                          </div>
                          <Space size={8}>
                            <Select
                              size="small"
                              style={{ width: 168 }}
                              value={perFileRoles[file.uid] ?? uploadRole}
                              disabled={indexing}
                              onChange={(role) => setPerFileRoles((current) => ({ ...current, [file.uid]: role }))}
                              options={Object.entries(knowledgeRoleLabels).map(([value, label]) => ({ value, label }))}
                            />
                            <Button
                              size="small"
                              type="text"
                              danger
                              disabled={indexing}
                              icon={<DeleteOutlined />}
                              onClick={() => {
                                setUploadFiles((current) => current.filter((item) => item.uid !== file.uid));
                                setPerFileRoles((current) => {
                                  const next = { ...current };
                                  delete next[file.uid];
                                  return next;
                                });
                              }}
                            />
                          </Space>
                        </div>
                      ))}
                    </div>
                  )}
                </Space>
              </div>
            )}

            {batchUploadErrors.length > 0 && (
              <Alert
                type="warning"
                showIcon
                closable
                onClose={() => setBatchUploadErrors([])}
                message={`有 ${batchUploadErrors.length} 个文件未入队`}
                description={batchUploadErrors.map((item) => `${item.filename}：${item.error}`).join("；")}
              />
            )}

            {visibleAsyncTasks.length > 0 && (
              <div className="geist-list-frame">
                <div className="settings-row" style={{ background: "var(--tm-surface-hover)" }}>
                  <Space size={8}>
                    {hasProcessingKnowledge ? <LoadingOutlined /> : <span className="geist-dot geist-dot--ok" />}
                    <Text strong>
                      {hasProcessingKnowledge
                        ? `后台异步索引进行中（${visibleAsyncTasks.filter((t) => t.status === "processing").length} / ${visibleAsyncTasks.length} 正在解析向量化，可自由切换页面）`
                        : `本批异步索引已完成（成功 ${visibleAsyncTasks.filter((t) => t.status === "indexed").length}，失败 ${visibleAsyncTasks.filter((t) => t.status === "failed").length}）`}
                    </Text>
                  </Space>
                  {!hasProcessingKnowledge && (
                    <Button
                      size="small"
                      type="link"
                      onClick={() => setTrackedAsyncJobs((current) => current.filter((job) => job.projectId !== selectedProjectId))}
                    >
                      收起记录
                    </Button>
                  )}
                </div>
                {visibleAsyncTasks.map((task) => (
                  <div key={task.documentId} className="settings-row">
                    <div className="settings-row-main">
                      <Space size={6} wrap>
                        <Text>{task.filename}</Text>
                        <Tag>{task.roleLabel}</Tag>
                      </Space>
                      {task.status === "failed" && task.error && (
                        <div className="geist-row-sub" style={{ color: "var(--tm-danger)" }}>{task.error}</div>
                      )}
                    </div>
                    <div className="settings-row-status">
                      {task.status === "processing" ? (
                        <>
                          <LoadingOutlined style={{ color: "var(--tm-accent)" }} />
                          <span>解析索引中...</span>
                        </>
                      ) : task.status === "indexed" ? (
                        <>
                          <span className="geist-dot geist-dot--ok" />
                          <span>{task.reused ? "复用索引 · 已加入" : `已索引 ${task.chunkCount} 片段 · 已加入`}</span>
                        </>
                      ) : (
                        <>
                          <span className="geist-dot geist-dot--danger" />
                          <span>索引失败</span>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {knowledgeBindings.length === 0 ? (
              <div className="geist-list-frame" style={{ padding: "24px 16px" }}>
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="暂未配置项目知识库（按需上传即可，不影响直接开始需求分析与用例生成）"
                />
              </div>
            ) : (
              <div className="geist-list-frame">
                {knowledgeBindings.map((item) => {
                  const isFormalActive = item.authorityStatus === "active";
                  const isFullText = isFormalActive || item.alwaysIncludeFullText;
                  const rowBusy = updatingBindingId === item.id;
                  return (
                    <div key={item.id} className="settings-row">
                      <div className="settings-row-main">
                        <Space wrap size={6}>
                          <Text strong>{item.filename}</Text>
                          {isFormalActive ? (
                            <Tag color="green">{authorityLabels.active}</Tag>
                          ) : isFullText ? (
                            <Tag color="blue">常驻全文</Tag>
                          ) : (
                            <Tag>按需 RAG</Tag>
                          )}
                        </Space>
                        <div className="geist-row-sub">
                          {item.chunkCount} 个检索片段 · SHA-256 {item.sha256.slice(0, 10)} · {item.boundBy}
                          {item.authority && ` · ${item.authority.documentKey} (${item.authority.revision})`}
                        </div>
                      </div>
                      <Space size={10} wrap>
                        {canWriteKnowledge ? (
                          <Tooltip title={item.authority ? "已设为正式依据，修改用途请先撤销正式依据确认" : "可随时切换用途，无需重新上传或重建索引"}>
                            <Select
                              size="small"
                              style={{ width: 158 }}
                              value={item.role}
                              disabled={rowBusy || Boolean(item.authority)}
                              onChange={(nextRole) => void updateKnowledgeBinding(item.id, { role: nextRole })}
                              options={Object.entries(knowledgeRoleLabels).map(([value, label]) => ({ value, label }))}
                            />
                          </Tooltip>
                        ) : (
                          <Tag>{knowledgeRoleLabels[item.role]}</Tag>
                        )}
                        {canWriteKnowledge && (
                          <Tooltip
                            title={
                              isFormalActive
                                ? "已设为生效中的正式依据，每次分析自动带入全文"
                                : "开启后每次分析自动带入全文（适合核心架构/接口规范，且不重复占 RAG 名额）；关闭则仅按需 RAG 召回，更省 Token"
                            }
                          >
                            <Space size={4}>
                              <Text type="secondary" style={{ fontSize: 12 }}>常驻全文</Text>
                              <Switch
                                size="small"
                                checked={isFullText}
                                loading={rowBusy}
                                disabled={rowBusy || isFormalActive}
                                onChange={(checked) => void updateKnowledgeBinding(item.id, { alwaysIncludeFullText: checked })}
                              />
                            </Space>
                          </Tooltip>
                        )}
                        {canApproveKnowledge && item.documentStatus === "indexed" && ["business_rules", "policy"].includes(item.role) && (
                          <Button
                            size="small"
                            type="link"
                            onClick={() => {
                              authorityForm.resetFields();
                              if (item.authority) authorityForm.setFieldsValue(item.authority);
                              setAuthorityBinding(item);
                            }}
                          >
                            {item.authority ? "正式依据设置" : "设为正式依据"}
                          </Button>
                        )}
                        <Button
                          size="small"
                          type="link"
                          danger
                          disabled={!canWriteKnowledge || Boolean(item.authority)}
                          onClick={() => void removeKnowledgeBinding(item.id)}
                        >
                          移除
                        </Button>
                      </Space>
                    </div>
                  );
                })}
              </div>
            )}
          </Space>
        </Card>
      </Space>

      <Modal title={editingProject ? "编辑项目" : "新建项目"} open={projectModalOpen} onCancel={() => setProjectModalOpen(false)} onOk={() => void saveProject()} okText="保存" cancelText="取消" confirmLoading={loading} destroyOnHidden>
        <Form form={projectForm} layout="vertical">
          <Form.Item label="项目名称" name="name" rules={[{ required: true, message: "请填写项目名称" }]}><Input placeholder="例如：AI 售后系统" /></Form.Item>
          <Form.Item label="项目标识" name="code" rules={[{ required: true, message: "请填写项目标识" }, { pattern: /^[a-z0-9][a-z0-9_-]{1,31}$/, message: "使用 2-32 位小写字母、数字、下划线或短横线" }]}><Input placeholder="例如：ai-after-sales" /></Form.Item>
          <Form.Item label="项目说明" name="description"><TextArea rows={3} placeholder="说明业务范围和测试目标" /></Form.Item>
        </Form>
      </Modal>

      <Modal title={editingEnvironment ? "编辑测试环境" : "新增测试环境"} open={environmentModalOpen} onCancel={() => setEnvironmentModalOpen(false)} onOk={() => void saveEnvironment()} okText="保存" cancelText="取消" confirmLoading={loading} destroyOnHidden>
        <Form form={environmentForm} layout="vertical">
          <Form.Item label="环境名称" name="name" rules={[{ required: true, message: "请填写环境名称" }]}><Input placeholder="例如：测试环境" /></Form.Item>
          <Form.Item label="Base URL" name="baseUrl" rules={[{ required: true, message: "请填写 Base URL" }, { type: "url", message: "请填写完整的 HTTP/HTTPS 地址" }]}><Input placeholder="例如：http://127.0.0.1:8080" /></Form.Item>
          <Form.Item label="公共 Header" name="headersText" extra="每行一条 Name: Value。Authorization、Cookie、Token、API Key 等敏感信息会被拒绝保存。">
            <TextArea rows={4} placeholder={"例如：\nX-Tenant-ID: demo\nAccept-Language: zh-CN"} />
          </Form.Item>
          <Form.Item label="公共变量" name="variablesText" extra="每行一条 name=value，可在 YAML 中以 ${name} 引用。Token、密码、API Key 和 baseUrl 等敏感或保留变量会被拒绝保存。">
            <TextArea rows={4} placeholder={"例如：\ntenantId=demo\nchannel=web"} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal title="API / UI 自动化配置" open={automationModalOpen} onCancel={() => setAutomationModalOpen(false)} onOk={() => void saveAutomation()} okText="保存" cancelText="取消" confirmLoading={loading} destroyOnHidden>
        <Form form={automationForm} layout="vertical">
          <Form.Item label="API 默认环境" name="defaultApiEnvironmentId" extra="API 自动化进入页面后默认使用，可在单次运行时切换。">
            <Select allowClear placeholder="请选择默认环境" options={(selectedProject?.environments ?? []).map((item) => ({ value: item.id, label: `${item.name} · ${item.baseUrl}` }))} />
          </Form.Item>
          <Form.Item label="UI 默认环境" name="defaultUiEnvironmentId" extra="作为 Playwright 的目标页面 Base URL。">
            <Select allowClear placeholder="请选择默认环境" options={(selectedProject?.environments ?? []).map((item) => ({ value: item.id, label: `${item.name} · ${item.baseUrl}` }))} />
          </Form.Item>
          <Form.Item label="Playwright Git 仓库根目录" name="uiRepositoryPath" extra="保存时检查仓库；执行页只读取，不再重复填写。">
            <Input placeholder="例如：F:\\TestMesh" />
          </Form.Item>
        </Form>
      </Modal>
      <Modal title="复用已有全局文档库" open={libraryOpen} onCancel={() => setLibraryOpen(false)} footer={null} width={720}
        closable={!indexing} maskClosable={false} keyboard={!indexing} destroyOnHidden>
        <Paragraph type="secondary">可直接将其他项目已索引的知识文档复用到当前项目，避免重复解析与向量化。</Paragraph>
        <List size="small" rowKey="id" pagination={{ pageSize: 6, hideOnSinglePage: true }}
          dataSource={knowledgeDocuments} locale={{ emptyText: "暂无已索引文档" }}
          renderItem={(item) => <List.Item actions={[
            <Button key="bind" type="link" disabled={!canWriteKnowledge || !selectedProject || indexing || item.status !== "indexed"}
              onClick={() => openKnowledgeBinding(item.id)}>加入当前项目</Button>,
            ...(user?.role === "admin" ? [<Popconfirm key="delete" title="永久删除知识文档？"
              description="原文件和索引都将删除。已绑定的文档须先从所有项目移除。"
              okText="删除" cancelText="取消" onConfirm={() => void deleteKnowledgeDocument(item.id)}>
              <Button type="link" danger icon={<DeleteOutlined />} loading={deletingDocument === item.id}
                disabled={indexing || item.status === "processing" || Boolean(item.bindingCount)}>删除</Button>
            </Popconfirm>] : []),
          ]}>
            <List.Item.Meta title={item.filename} description={<Space wrap>
              <Tag color={item.status === "indexed" ? "green" : item.status === "failed" ? "red" : "blue"}>
                {item.status === "indexed" ? `已索引 · ${item.chunkCount} 个片段` : item.status === "failed" ? "索引失败" : "正在建立索引"}
              </Tag>
              <Text type="secondary">已被 {item.bindingCount ?? 0} 个项目引用</Text>
              {item.error && <Text type="danger">{item.error}</Text>}
            </Space>} />
          </List.Item>}
        />
      </Modal>
      <Modal title="项目正式依据" open={Boolean(authorityBinding)} onCancel={() => setAuthorityBinding(undefined)} confirmLoading={loading} okText="保存确认" cancelText="关闭" destroyOnHidden
        onOk={() => { if (authorityBinding) void authorityForm.validateFields().then((values) => saveAuthority(authorityBinding, { ...values, effectiveUntil: values.effectiveUntil || null }), () => undefined); }}>
        <Paragraph>{authorityBinding?.filename} 在有效期内会作为正式资料进入新一轮需求分析，可逐项引用。</Paragraph>
        <Form form={authorityForm} layout="vertical">
          <Form.Item label="制度编号" name="documentKey" rules={[{ required: true, whitespace: true }]}><Input maxLength={120} /></Form.Item>
          <Form.Item label="正式版本" name="revision" rules={[{ required: true, whitespace: true }]}><Input maxLength={80} /></Form.Item>
          <Form.Item label="生效日期（含当天）" name="effectiveFrom" rules={[{ required: true }]}><Input type="date" /></Form.Item>
          <Form.Item label="失效日期（选填，当天起失效）" name="effectiveUntil"><Input type="date" /></Form.Item>
          <Form.Item label="适用范围" name="scope" rules={[{ required: true, whitespace: true }]}><TextArea rows={2} maxLength={500} /></Form.Item>
        </Form>
        {authorityBinding?.authority && <Popconfirm title="撤销本项目的正式依据确认？" okText="撤销确认" cancelText="返回" onConfirm={() => saveAuthority(authorityBinding, null)}><Button danger type="link" disabled={loading}>撤销确认</Button></Popconfirm>}
      </Modal>
      <Modal title="选择文档在本项目中的用途" open={knowledgeModalOpen} onCancel={() => setKnowledgeModalOpen(false)} onOk={() => void saveKnowledgeBinding()} okText="加入本项目" confirmLoading={loading} destroyOnHidden>
        <Form form={knowledgeForm} layout="vertical">
          <Form.Item label="已索引知识文档" name="documentId" rules={[{ required: true, message: "请选择知识文档" }]}>
            <Select showSearch optionFilterProp="label" getPopupContainer={(trigger) => trigger.parentElement ?? document.body} placeholder="只显示已完成索引的文档" options={knowledgeDocuments.filter((item) => item.status === "indexed").map((item) => ({ value: item.id, label: `${item.filename} · ${item.chunkCount} 个片段` }))} />
          </Form.Item>
          <Form.Item label="在本项目中的用途" name="role" rules={[{ required: true, message: "请选择文档用途" }]}>
            <Select virtual={false} getPopupContainer={(trigger) => trigger.parentElement ?? document.body} options={Object.entries(knowledgeRoleLabels).map(([value, label]) => ({ value, label }))} />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title="项目级模型与推理覆盖"
        open={modelOverrideModalOpen}
        onCancel={() => setModelOverrideModalOpen(false)}
        onOk={() => void saveModelOverride()}
        okText="保存覆盖"
        confirmLoading={loading}
        destroyOnHidden
      >
        <Form form={modelOverrideForm} layout="vertical">
          <Form.Item name="enabled" label="启用项目专属覆盖（关闭则继承系统默认）" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item noStyle shouldUpdate={(prev, cur) => prev.enabled !== cur.enabled}>
            {({ getFieldValue }) => getFieldValue("enabled") ? (
              <>
                <Form.Item
                  name="defaultModel"
                  label="项目默认模型（支持 OpenAI / Gemini）"
                  rules={[{ required: true, message: "请填写模型名称" }]}
                  extra={
                    <Flex gap={6} wrap style={{ marginTop: 6 }}>
                      {MODEL_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          className="filter-pill"
                          style={{ fontSize: 12, padding: "2px 8px" }}
                          onClick={() => modelOverrideForm.setFieldValue("defaultModel", preset)}
                        >
                          {preset}
                        </button>
                      ))}
                    </Flex>
                  }
                >
                  <Input placeholder={systemDefaultModel} />
                </Form.Item>
                <Row gutter={12}>
                  <Col span={12}>
                    <Form.Item name="stage1ReasoningEffort" label="深度分析推理强度" extra="需求分析与测试策略（推荐 high）">
                      <Select options={[{ value: "low", label: "low · 轻量" }, { value: "medium", label: "medium · 均衡" }, { value: "high", label: "high · 深度（推荐）" }]} />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item name="stage2ReasoningEffort" label="结构化与用例展开强度" extra="资产投影与用例生成（推荐 low）">
                      <Select options={[{ value: "low", label: "low · 快速（推荐）" }, { value: "medium", label: "medium · 均衡" }, { value: "high", label: "high · 高强度" }]} />
                    </Form.Item>
                  </Col>
                </Row>
              </>
            ) : (
              <Alert type="info" showIcon message={`当前将自动继承系统默认模型（${systemDefaultModel}）`} />
            )}
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        title="添加项目成员"
        open={memberModalOpen}
        onCancel={() => setMemberModalOpen(false)}
        onOk={() => void addProjectMember()}
        okText="保存成员"
        confirmLoading={loading}
        destroyOnHidden
      >
        <Form form={memberForm} layout="vertical">
          <Form.Item name="userId" label="选择账号" rules={[{ required: true, message: "请选择成员账号" }]}>
            <Select
              showSearch
              optionFilterProp="label"
              placeholder="搜索已启用的团队账号"
              options={userDirectory
                .filter((entry) => !projectMembers.some((member) => member.userId === entry.id))
                .map((entry) => ({
                  value: entry.id,
                  label: `${entry.displayName} (@${entry.username})`,
                }))}
            />
          </Form.Item>
          <Form.Item name="role" label="项目角色" rules={[{ required: true, message: "请选择项目角色" }]}>
            <Select options={Object.entries(projectMemberRoleLabels).map(([value, label]) => ({ value, label }))} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
