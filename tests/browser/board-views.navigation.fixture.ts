// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia
export function useRouter() { return { push: (url: string) => { window.location.hash = url; }, replace: (url: string) => { window.location.hash = url; }, refresh: () => {} }; }
export const unstable_rethrow = () => {};
