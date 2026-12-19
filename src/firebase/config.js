import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore';

/**
 * Firebase Client Configuration
 * Configuration values are read from Vite environment variables (VITE_FIREBASE_*).
 */
const firebaseConfig = {
  apiKey: import.meta.env?.VITE_FIREBASE_API_KEY || '',
  authDomain: import.meta.env?.VITE_FIREBASE_AUTH_DOMAIN || '',
  projectId: import.meta.env?.VITE_FIREBASE_PROJECT_ID || '',
  storageBucket: import.meta.env?.VITE_FIREBASE_STORAGE_BUCKET || '',
  messagingSenderId: import.meta.env?.VITE_FIREBASE_MESSAGING_SENDER_ID || '',
  appId: import.meta.env?.VITE_FIREBASE_APP_ID || ''
};

/**
 * Check if Firebase configuration has been filled in by the user
 */
export function isFirebaseConfigured() {
  return Boolean(
    firebaseConfig.apiKey &&
    firebaseConfig.apiKey !== 'your_firebase_api_key_here' &&
    firebaseConfig.projectId &&
    firebaseConfig.projectId !== 'your_project_id' &&
    firebaseConfig.authDomain
  );
}

// Initialize Firebase only once
let app;
let auth;
let db;

try {
  if (!getApps().length) {
    app = initializeApp(firebaseConfig);
  } else {
    app = getApp();
  }
  auth = getAuth(app);
  db = getFirestore(app);
  const emulatorHost = import.meta.env?.VITE_FIRESTORE_EMULATOR_HOST;
  if (import.meta.env?.DEV && emulatorHost) {
    const [host, portStr] = emulatorHost.split(':');
    connectFirestoreEmulator(db, host || '127.0.0.1', parseInt(portStr || '8080', 10));
  }
} catch (error) {
  console.warn('Firebase initialization warning:', error.message);
}

export { app, auth, db, firebaseConfig };
