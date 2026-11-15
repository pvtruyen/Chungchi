import {
  signInWithPopup,
  signInWithEmailAndPassword,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
  signOut,
} from 'firebase/auth';
import { auth, firebaseConfig } from './firebaseConfig';

export { auth };

const adminGoogleProvider = new GoogleAuthProvider();
adminGoogleProvider.setCustomParameters({
  prompt: 'select_account',
});

export function formatFirebaseAuthErrorVi(err: unknown): string {
  const code = ((err as { code?: string } | null)?.code || '').toLowerCase();
  const rawMsg = err instanceof Error ? err.message : String(err);
  const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';

  if (code === 'auth/unauthorized-domain' || rawMsg.includes('auth/unauthorized-domain')) {
    return `Tên miền "${currentHost}" chưa được cấp phép trong Firebase Authentication! Hãy vào Firebase Console (${firebaseConfig.projectId}) -> Authentication -> Settings -> Authorized domains -> Add domain và thêm "${currentHost}".`;
  }
  if (code === 'auth/popup-blocked') {
    return 'Trình duyệt đang chặn cửa sổ đăng nhập Google (Popup). Vui lòng cho phép mở popup cho trang web này rồi thử lại.';
  }
  if (code === 'auth/popup-closed-by-user') {
    return 'Bạn đã đóng cửa sổ đăng nhập Google trước khi hoàn tất.';
  }
  if (code === 'auth/invalid-api-key' || rawMsg.includes('invalid-api-key')) {
    return `API Key Firebase của dự án "${firebaseConfig.projectId}" không hợp lệ. Vui lòng kiểm tra biến môi trường VITE_FIREBASE_API_KEY trên Vercel.`;
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Phương thức đăng nhập này chưa được bật trong Firebase Console -> Authentication -> Sign-in method.';
  }
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return 'Email hoặc mật khẩu tài khoản Firebase không chính xác.';
  }
  return rawMsg;
}

export const initAuth = (
  onAuthSuccess?: (user: User) => void,
  onAuthFailure?: () => void
) => {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (onAuthSuccess) onAuthSuccess(user);
    } else {
      if (onAuthFailure) onAuthFailure();
    }
  });
};

/**
 * Đăng nhập Google cho Cán bộ Quản trị (Firebase Auth)
 */
export const googleSignInAdmin = async (): Promise<{ user: User }> => {
  const result = await signInWithPopup(auth, adminGoogleProvider);
  return { user: result.user };
};

/**
 * Đăng nhập bằng Email và Mật khẩu qua Firebase Authentication
 */
export const emailSignInAdmin = async (
  email: string,
  password: string
): Promise<{ user: User }> => {
  const result = await signInWithEmailAndPassword(auth, email.trim(), password);
  return { user: result.user };
};

export const getCurrentFirebaseUser = (): User | null => {
  return auth.currentUser;
};

export const logoutGoogle = async () => {
  await signOut(auth);
};
