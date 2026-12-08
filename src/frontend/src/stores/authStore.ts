import { create } from 'zustand';
import Cookies from 'js-cookie';

interface User {
  id: string;
  email: string;
  fullName: string;
  role: string;
  phone?: string;
  avatarUrl?: string;
  hasPassword?: boolean;
}

interface AuthState {
  user: User | null;
  isAuthenticated: boolean;
  isAuthModalOpen: boolean;
  login: (user: User) => void;
  logout: () => void;
  initialize: () => void;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  updateUser: (partial: Partial<User>) => void;
  isInitialized: boolean;
}

const getCookieOptions = () => ({
  expires: 7,
  path: '/',
  sameSite: 'lax' as const,
  secure: typeof window !== 'undefined' && window.location.protocol === 'https:',
});

let sessionVerifyPromise: Promise<void> | null = null;

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  isAuthenticated: false,
  isAuthModalOpen: false,
  isInitialized: false,

  openAuthModal: () => set({ isAuthModalOpen: true }),
  closeAuthModal: () => set({ isAuthModalOpen: false }),

  login: (user) => {
    Cookies.set('user', JSON.stringify(user), getCookieOptions());
    set({ user, isAuthenticated: true });
  },

  // Merge partial profile updates into state and cookie
  updateUser: (partial) => {
    const current = useAuthStore.getState().user;
    if (!current) return;
    const updated = { ...current, ...partial };
    Cookies.set('user', JSON.stringify(updated), getCookieOptions());
    set({ user: updated });
  },

  logout: () => {
    Cookies.remove('user', { path: '/' });
    set({ user: null, isAuthenticated: false });
  },

  initialize: () => {
    if (typeof window === 'undefined') {
      set({ isInitialized: true });
      return;
    }

    const userStr = Cookies.get('user');
    if (userStr) {
      try {
        const user = JSON.parse(userStr);
        set({ user, isAuthenticated: true, isInitialized: true });
      } catch {
        Cookies.remove('user', { path: '/' });
        set({ user: null, isAuthenticated: false, isInitialized: true });
      }
    } else {
      set({ isInitialized: true });
    }

    // Re-verify HttpOnly JWT session against /auth/me once to prevent client cookie spoofing
    if (!sessionVerifyPromise && userStr) {
      const apiBase = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080';
      sessionVerifyPromise = fetch(`${apiBase}/auth/me`, {
        credentials: 'include',
      })
        .then(async (res) => {
          if (res.ok) {
            const data = await res.json();
            if (data?.user) {
              Cookies.set('user', JSON.stringify(data.user), getCookieOptions());
              set({ user: data.user, isAuthenticated: true, isInitialized: true });
            }
          } else if (res.status === 401) {
            Cookies.remove('user', { path: '/' });
            set({ user: null, isAuthenticated: false, isInitialized: true });
          }
        })
        .catch(() => {
          // Keep existing state on transient network failure
        })
        .finally(() => {
          sessionVerifyPromise = null;
        });
    }
  }
}));
