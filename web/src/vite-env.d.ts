/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_API?: string;
  readonly VITE_AUTH?: string;
  readonly VITE_API_URL?: string;
  readonly VITE_TURNSTILE_SITE_KEY?: string;
  readonly VITE_COGNITO_DOMAIN?: string;
  readonly VITE_COGNITO_CLIENT_ID?: string;
  readonly VITE_COGNITO_GOOGLE?: string;
}
