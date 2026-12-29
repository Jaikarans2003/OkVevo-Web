import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, GoogleAuthProvider } from 'firebase/auth';
import { env } from '@/config/env';

const firebaseConfig = {
  apiKey: env.firebase.apiKey,
  authDomain: env.firebase.authDomain,
  projectId: env.firebase.projectId,
  storageBucket: env.firebase.storageBucket,
  messagingSenderId: env.firebase.messagingSenderId,
  appId: env.firebase.appId,
  databaseURL: env.firebase.databaseURL,
};

export const firebaseApp: FirebaseApp =
  getApps().length === 0 ? initializeApp(firebaseConfig) : getApps()[0];

export const auth = getAuth(firebaseApp);
// Only for `npm run local`: a pretend sign-in on this computer. Never in a real build.
if (process.env.NODE_ENV === 'development' && process.env.NEXT_PUBLIC_LOCAL_SIGN_IN) {
  connectAuthEmulator(auth, process.env.NEXT_PUBLIC_LOCAL_SIGN_IN, { disableWarnings: true });
}
export const googleProvider = new GoogleAuthProvider();
