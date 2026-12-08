// Injection token for the active AI provider strategy
export const AI_PROVIDER = 'AI_PROVIDER';

export interface AiProviderService {
  summarize(text: string): Promise<string | null>;
}
