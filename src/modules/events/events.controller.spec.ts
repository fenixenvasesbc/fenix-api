import { Test, TestingModule } from '@nestjs/testing';
import { EventsController } from './events.controller';
import { createMock } from 'src/common/testing/create-mock';

describe('EventsController', () => {
  let controller: EventsController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [EventsController],
    })
      .useMocker(createMock)
      .compile();

    controller = module.get<EventsController>(EventsController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
