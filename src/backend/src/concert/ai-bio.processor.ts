import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Job } from 'bullmq';
import type { Repository } from 'typeorm';
import { Concert } from '../entities/concert.entity';
import { AI_PROVIDER } from '../ai-provider/ai-provider.interface';
import type { AiProviderService } from '../ai-provider/ai-provider.interface';
import { cleanPdfText } from '../ai-provider/utils/clean-pdf-text';

// pdf-parse v1 export default function
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse');

type PdfBioJobData = { concertId: string; cleanText?: string; pdfBuffer?: string };

@Processor('ticketbox.concert.ai-bio')
export class AiBioProcessor extends WorkerHost {
  constructor(
    @InjectRepository(Concert) private readonly concertRepo: Repository<Concert>,
    @Inject(AI_PROVIDER) private readonly aiProvider: AiProviderService,
  ) {
    super();
  }

  async process(job: Job<PdfBioJobData>) {
    const { concertId, cleanText: preExtracted, pdfBuffer } = job.data;

    try {
      let cleanText = preExtracted ?? '';
      if (!cleanText && pdfBuffer) {
        const buffer = Buffer.from(pdfBuffer, 'base64');
        const { text: rawText } = await pdfParse(buffer);
        cleanText = cleanPdfText(rawText);
      }

      const description = await this.aiProvider.summarize(cleanText);

      await this.concertRepo.update(concertId, {
        description: description ?? '',
        aiStatus: description ? 'DONE' : 'FAILED',
      });
    } catch (error) {
      // Only mark FAILED on the final retry attempt so UI reflects ongoing retries
      const maxAttempts = job.opts.attempts ?? 1;
      if (job.attemptsMade + 1 >= maxAttempts) {
        await this.concertRepo.update(concertId, { aiStatus: 'FAILED' });
      }
      throw error;
    }
  }
}

