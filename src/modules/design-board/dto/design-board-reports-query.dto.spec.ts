import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DesignBoardReportsQueryDto } from './create-design-request.dto';

async function errorsFor(query: Record<string, unknown>) {
  const dto = plainToInstance(DesignBoardReportsQueryDto, query);
  return validate(dto, { whitelist: true, forbidNonWhitelisted: true });
}

describe('DesignBoardReportsQueryDto.country', () => {
  it('acepta un pais valido', async () => {
    expect(await errorsFor({ country: 'FR' })).toHaveLength(0);
  });

  it('es opcional', async () => {
    expect(await errorsFor({})).toHaveLength(0);
  });

  it('rechaza un pais que no existe', async () => {
    const errors = await errorsFor({ country: 'XX' });
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('country');
  });
});
