export interface ContactPayload {
  full_name: string;
  email: string;
  topic: string;
  notes: string;
}

const REQUEST_TIMEOUT_MS = 10_000;

export function getContactEndpoint(): string | null {
  const rawEndpoint = import.meta.env.VITE_CONTACT_ENDPOINT;
  if (typeof rawEndpoint !== "string") {
    return null;
  }

  const trimmed = rawEndpoint.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export async function submitContact(payload: ContactPayload): Promise<boolean> {
  const endpoint = getContactEndpoint();
  if (!endpoint) {
    return false;
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        full_name: payload.full_name,
        email: payload.email,
        topic: payload.topic,
        notes: payload.notes,
      }),
      signal: controller.signal,
    });

    return response.ok;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timeoutId);
  }
}
