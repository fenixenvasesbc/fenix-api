import { Test, TestingModule } from '@nestjs/testing';
import { MediaUploadController } from './media-upload.controller';
import { createMock } from 'src/common/testing/create-mock';

describe('MediaUploadController', () => {
  let controller: MediaUploadController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [MediaUploadController],
    })
      .useMocker(createMock)
      .compile();

    controller = module.get<MediaUploadController>(MediaUploadController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
