/** Takes the cross-process lock on dist/. Resolves to the function that releases it. */
export function acquireBuildLock(root: string, timeoutMs?: number): Promise<() => void>;
