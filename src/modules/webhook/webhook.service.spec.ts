import { Test, TestingModule } from '@nestjs/testing';
import { WebhookService } from './webhook.service';
import { createMock } from 'src/common/testing/create-mock';

describe('WebhookService', () => {
  let service: WebhookService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [WebhookService],
    })
      .useMocker(createMock)
      .compile();

    service = module.get<WebhookService>(WebhookService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
