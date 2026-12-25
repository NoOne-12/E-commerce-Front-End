import { useContext } from 'react';
import { AuthContext, type AuthContextValue } from '../context/AuthContext.ts';

/**
 * Returns the active authentication context and session actions.
 */
export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
