import { createContext, useContext } from "react";

export const EnvironmentContext = createContext(null);

export function useEnvironmentId() {
  return useContext(EnvironmentContext);
}
