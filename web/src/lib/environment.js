import { createContext, useContext } from "react";

export const EnvironmentContext = createContext({ environmentId: null, role: null });

export function useEnvironmentId() {
  return useContext(EnvironmentContext).environmentId;
}

export function useCanOperate() {
  const { role } = useContext(EnvironmentContext);
  return role === "operator" || role === "admin";
}
