const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';

export interface HealthResponse {
  success: boolean;
  data: {
    status: string;
    environment: string;
    timestamp: string;
    uptimeSeconds: number;
  };
}

export async function fetchHealth(): Promise<HealthResponse> {
  const response = await fetch(`${API_BASE_URL}/health`, {
    credentials: 'include',
  });

  if (!response.ok) {
    throw new Error(`Health check failed with status ${response.status}`);
  }

  return response.json() as Promise<HealthResponse>;
}
