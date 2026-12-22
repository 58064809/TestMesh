import { createContext, useContext } from "react";

export type SessionUser = {
  id: string;
  username: string;
  displayName: string;
  email?: string;
  role: "admin" | "product_owner" | "tester" | "approver" | "viewer";
  status?: "active" | "pending" | "disabled";
  createdAt?: string;
  lastLoginAt?: string | null;
};

export const AuthContext = createContext<SessionUser | null>(null);
export const AuthActionsContext = createContext<{
  logout: () => Promise<void>;
  refreshSession: () => Promise<void>;
}>({
  logout: async () => {},
  refreshSession: async () => {},
});

export const useSessionUser = () => useContext(AuthContext);
export const useAuthActions = () => useContext(AuthActionsContext);
