import { Test, TestingModule } from '@nestjs/testing';
import { WebhookController } from './webhook.controller';
import { createMock } from 'src/common/testing/create-mock';

describe('WebhookController', () => {
  let controller: WebhookController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [WebhookController],
    })
      .useMocker(createMock)
      .compile();

    controller = module.get<WebhookController>(WebhookController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
