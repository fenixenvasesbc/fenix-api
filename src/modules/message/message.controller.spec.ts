import { Test, TestingModule } from '@nestjs/testing';
import { MessageController } from './message.controller';
import { createMock } from 'src/common/testing/create-mock';

describe('MessageController', () => {
  let controller: MessageController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [MessageController],
    })
      .useMocker(createMock)
      .compile();

    controller = module.get<MessageController>(MessageController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
