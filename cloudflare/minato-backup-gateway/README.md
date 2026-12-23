# MINATO Backup Gateway (Cloudflare Workers Free — Sin R2, Sin Tarjeta)

Gateway HTTP centralizado y gratuito para que **todas tus cuentas autorizadas de Google AI Studio** compartan el mismo espacio de respaldos en `josuepm2007-dot/MINATO-PROJECT-BACKUPS` **sin configurar el token de GitHub en AI Studio**.

## Qué hace
- Verifica cada petición usando el **Firebase ID Token (RS256)** de la cuenta que inició sesión en MINATO (`gentle-scout-bc43l`).
- Solo permite correos verificados incluidos en el secreto `ALLOWED_EMAILS`.
- Bloquea cualquier acceso fuera de `josuepm2007-dot/MINATO-PROJECT-BACKUPS` y fuera de `minato-backups/shared/`.
- Bloquea `josuepm2007-dot/Minato.5.1.0` y cualquier método distinto de `GET`/`PUT`.
- Hace streaming de blobs `>1 MB` para respetar el límite de `128 MB` de RAM del plan gratuito.
- **No usa R2, no usa KV, no requiere tarjeta de crédito.**

## Configuración manual única en Cloudflare

1. Crea una cuenta gratuita en **Cloudflare** (no agregues tarjeta ni actives R2).
2. Despliega este Worker desde esta carpeta (`cloudflare/minato-backup-gateway`):
   - **Opción Dashboard (sin CLI):** Workers & Pages → Create → Create Worker → pega `src/index.ts` → Deploy.
   - **Opción CLI (`wrangler`):**
     ```bash
     npx wrangler login
     npx wrangler deploy
     ```
3. Configura los **Secrets** (encrypted) una sola vez en Cloudflare (**Settings → Variables and Secrets → Add → Secret** o mediante `npx wrangler secret put <NOMBRE>`):
   - `GITHUB_BACKUP_TOKEN` → tu GitHub Fine-grained PAT (`Contents: Read and write`, `Metadata: Read-only`, únicamente sobre `josuepm2007-dot/MINATO-PROJECT-BACKUPS`).
   - `ALLOWED_EMAILS` → correos Google verificados autorizados separados por coma (ej.: `claudeone93@gmail.com,otra-cuenta@gmail.com`).
4. Verifica las variables no secretas (ya definidas en `wrangler.toml`):
   - `FIREBASE_PROJECT_ID` = `gentle-scout-bc43l`
   - `GITHUB_BACKUP_REPO` = `josuepm2007-dot/MINATO-PROJECT-BACKUPS`
   - `GITHUB_BACKUP_BRANCH` = `main`
   - `SHARED_NAMESPACE` = `shared`
5. Copia la URL pública desplegada (ej.: `https://minato-backup-gateway.<tu-subdominio>.workers.dev`) y configúrala en MINATO como variable no secreta del servidor:
   - `MINATO_GITHUB_BACKUP_GATEWAY_URL=https://minato-backup-gateway.<tu-subdominio>.workers.dev`
   - `MINATO_GITHUB_BACKUP_REPO=josuepm2007-dot/MINATO-PROJECT-BACKUPS`
   - `MINATO_GITHUB_BACKUP_BRANCH=main`
   - `MINATO_GITHUB_BACKUP_SHARED_NAMESPACE=shared`

   *(Opcional: cuando confirmes la URL real del Worker, también puede fijarse como valor por defecto no secreto en la configuración de MINATO para no repetirla en ninguna cuenta.)*

## Seguridad
- **Nunca** pegues el token de GitHub en AI Studio, en el chat, en `wrangler.toml` ni en `src/`.
- **Nota sobre Firebase Auth:** si abres MINATO desde otra cuenta de AI Studio con un dominio `ais-dev-*.run.app` nuevo, asegúrate de que ese dominio esté permitido en **Firebase Console → Authentication → Settings → Authorized domains** para poder iniciar sesión y emitir el Firebase ID Token.
