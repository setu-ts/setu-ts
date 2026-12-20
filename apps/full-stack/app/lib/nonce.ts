import { createContext } from 'react';

/**
 * The request's Content-Security-Policy nonce, provided by entry.server.tsx and
 * read by the inline theme script in root.tsx. Undefined in the browser, where
 * hydration needs no nonce.
 */
export const NonceContext = createContext<string | undefined>(undefined);
