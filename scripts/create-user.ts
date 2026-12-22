import { createAnalysisPostgresResources } from "../server/requirement-analysis/postgres.js";
import { UserRoleSchema } from "../server/access-control/store.js";

const [username, displayName, roleValue] = process.argv.slice(2);
const password = process.env.TESTMESH_NEW_USER_PASSWORD;
if (!username || !displayName || !roleValue || !password) {
  throw new Error("用法：设置 TESTMESH_NEW_USER_PASSWORD 后执行 npm run auth:create-user -- <username> <displayName> <role>");
}
const resources = await createAnalysisPostgresResources();
try {
  const user = await resources.accessControlStore.createUser({ username, displayName, role: UserRoleSchema.parse(roleValue), password });
  console.log(JSON.stringify(user, null, 2));
} finally { await resources.close(); }

