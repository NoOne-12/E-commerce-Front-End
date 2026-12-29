import { createContext } from 'react';
import type {
  AddCartItemInput,
  CartActionError,
  CartDto,
  CartMergeSummaryDto,
  CartStatus,
} from '../types/cart.ts';

export interface CartState {
  cart: CartDto | null;
  status: CartStatus;
  isMutating: boolean;
  mutatingItemIds: readonly string[];
  itemCount: number;
  isCustomerOnlyRestricted: boolean;
  error: CartActionError | null;
  mergeSummary: CartMergeSummaryDto | null;
}

export interface CartContextValue extends CartState {
  refreshCart: () => Promise<CartDto | null>;
  retryMerge: () => Promise<CartDto | null>;
  addItem: (input: AddCartItemInput, idempotencyKey?: string) => Promise<CartDto>;
  updateItemQuantity: (itemId: string, quantity: number) => Promise<CartDto>;
  removeItem: (itemId: string) => Promise<CartDto>;
  clearError: () => void;
  dismissMergeSummary: () => void;
}

export const CartContext = createContext<CartContextValue | undefined>(undefined);
