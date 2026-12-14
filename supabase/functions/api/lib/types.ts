import type { Deps } from './deps.ts';

export type AppEnv = {
  Variables: {
    deps: Deps;
    userId: string;
    userEmail: string | undefined;
    accessToken: string;
    // Parsed request body, mirroring Express's req.body after express.json()
    // ({} when there is no JSON body).
    body: Record<string, any>;
  };
};
