import { createContext } from "react";

/** Lets an owner defer navigation while its native prompt can receive input. */
export const NativePromptOwner = createContext<(() => () => void) | null>(null);
