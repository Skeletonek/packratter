import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { showError } from './errorStore.js';

export interface ApiEnvelope {
  success?: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
}

export interface UserInfo {
  id: string;
  login: string;
  email: string | null;
  displayName: string | null;
  role: string;
  /** false for SSO-only accounts (absent in the login response) */
  hasPassword?: boolean;
  /** true once an admin hand-edited the role, so SSO claims stop managing it */
  roleManaged?: boolean;
}

// Signed-in browsers send the session cookie automatically; no token headers.
export function handleApiError(prefix: string, json: ApiEnvelope) {
  const code = json.error?.code ?? prefix;
  if (code === 'UNAUTHORIZED') {
    void goto(resolve('/login'));
    return;
  }
  showError(code, json.error?.message ?? 'Unexpected server response');
}

/**
 * The one fetch idiom: parse the envelope, route failures through the error
 * dialog (including the UNAUTHORIZED → login redirect) and hand back the
 * payload, or null so callers can bail early.
 */
async function request(
  url: string,
  init: RequestInit | undefined,
  prefix: string,
): Promise<(ApiEnvelope & { data?: unknown; pagination?: { total: number } }) | null> {
  const res = await fetch(url, init);
  let json: ApiEnvelope & { data?: unknown; pagination?: { total: number } };
  try {
    json = await res.json();
  } catch {
    showError(prefix, `${res.status} ${res.statusText || 'request failed'}`);
    return null;
  }
  if (!json.success) {
    handleApiError(prefix, json);
    return null;
  }
  return json;
}

export async function api<T>(
  url: string,
  init?: RequestInit,
  prefix = 'REQUEST_FAILED',
): Promise<T | null> {
  const json = await request(url, init, prefix);
  return (json?.data as T) ?? null;
}

/**
 * XHR-based upload for large bodies — unlike fetch it can report upload
 * progress. Same envelope/error handling as api(), or null on failure.
 */
export function apiUpload<T>(
  url: string,
  init: { method: string; headers?: Record<string, string>; body: Blob | File },
  prefix: string,
  onProgress: (percent: number) => void,
): Promise<T | null> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open(init.method, url);
    for (const [key, value] of Object.entries(init.headers ?? {})) {
      xhr.setRequestHeader(key, value);
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    const fail = (message: string) => {
      showError(prefix, message);
      resolve(null);
    };
    xhr.onerror = () => fail('request failed');
    xhr.onload = () => {
      let json: ApiEnvelope & { data?: unknown };
      try {
        json = JSON.parse(xhr.responseText) as ApiEnvelope;
      } catch {
        return fail(`${xhr.status} ${xhr.statusText || 'request failed'}`);
      }
      if (!json.success) {
        handleApiError(prefix, json);
        return resolve(null);
      }
      resolve((json.data as T) ?? null);
    };
    xhr.send(init.body);
  });
}

/** Paginated routes keep the row count beside data in the envelope. */
export async function apiPage<T>(
  url: string,
  init?: RequestInit,
  prefix = 'REQUEST_FAILED',
): Promise<{ data: T; pagination: { total: number } } | null> {
  const json = await request(url, init, prefix);
  if (!json) return null;
  return { data: json.data as T, pagination: json.pagination ?? { total: 0 } };
}
