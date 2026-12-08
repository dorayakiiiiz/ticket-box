import axios from 'axios';
import { useAuthStore } from '../stores/authStore';

// Backend runs on port 8080 according to the plan
const apiClient = axios.create({
  baseURL: process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080',
  timeout: 10000,
  withCredentials: true,
});

const AUTH_CREDENTIAL_PATHS = [
  '/auth/login',
  '/auth/change-password',
  '/auth/verify-otp',
  '/auth/reset-password',
  '/auth/me',
];

apiClient.interceptors.response.use(
  (response) => response,
  (error) => {
    const reqUrl: string = error.config?.url || '';
    const isCredentialCheck = AUTH_CREDENTIAL_PATHS.some((p) => reqUrl.includes(p));
    // Auto-logout only on expired session 401s, not credential verification failures
    if (error.response?.status === 401 && !isCredentialCheck) {
      useAuthStore.getState().logout();
    }
    return Promise.reject(error);
  }
);

export default apiClient;
