export type KnowledgeBindingRole =
  | "openapi"
  | "agent_contract"
  | "business_rules"
  | "test_data"
  | "historical_requirement"
  | "historical_defect"
  | "glossary"
  | "policy";

export function inferKnowledgeRoleFromFilename(filename: string): KnowledgeBindingRole {
  const lower = filename.trim().toLowerCase();
  const isStructured = /\.(ya?ml|json)$/i.test(lower);

  if (/(?:^|[^a-z])(openapi|swagger)(?:[^a-z]|$)/i.test(lower) || (isStructured && /(api|接口|契约|schema)/i.test(lower))) {
    return "openapi";
  }
  if (/(tool[_-]?registry|agent[_-]?contract|system[_-]?prompt|trace[_-]?contract|会话契约|工具注册)/i.test(lower)) {
    return "agent_contract";
  }
  if (/(缺陷|事故|故障|复盘|线上问题|踩坑|bug|defect|incident|postmortem|outage)/i.test(lower)) {
    return "historical_defect";
  }
  if (/(历史需求|往期需求|历史prd|historical[_-]?req)/i.test(lower)) {
    return "historical_requirement";
  }
  if (/(术语|词典|名词解释|glossary|terminology)/i.test(lower)) {
    return "glossary";
  }
  if (/(测试数据|样例|示例|演示数据|dialogue[_-]?sample|demo[_-]?data|fixture|mock)/i.test(lower) || /\.(jsonl|csv)$/i.test(lower)) {
    return "test_data";
  }
  if (/(政策|合规|制度|办法|管理办法|隐私|安全规范|policy|compliance)/i.test(lower)) {
    return "policy";
  }
  return "business_rules";
}
