import { useContext } from 'react';
import { CartContext, type CartContextValue } from '../context/CartContext.ts';

/**
 * Returns the active shopping cart context and cart mutation actions.
 */
export function useCart(): CartContextValue {
  const context = useContext(CartContext);
  if (!context) {
    throw new Error('useCart must be used within a CartProvider');
  }
  return context;
}
