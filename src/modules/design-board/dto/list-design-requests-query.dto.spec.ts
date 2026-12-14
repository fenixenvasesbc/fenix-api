import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListDesignRequestsQueryDto } from './create-design-request.dto';

// Los query params llegan como texto: así los convierte el ValidationPipe
// (transform: true) antes de llegar al servicio.
async function parse(query: Record<string, string>) {
  const dto = plainToInstance(ListDesignRequestsQueryDto, query);
  const errors = await validate(dto);
  return { dto, errors };
}

describe('ListDesignRequestsQueryDto.approvedAllMonths', () => {
  it('"true" se convierte en true', async () => {
    const { dto, errors } = await parse({ approvedAllMonths: 'true' });
    expect(errors).toHaveLength(0);
    expect(dto.approvedAllMonths).toBe(true);
  });

  it('"false" se convierte en false (no en true)', async () => {
    const { dto, errors } = await parse({ approvedAllMonths: 'false' });
    expect(errors).toHaveLength(0);
    expect(dto.approvedAllMonths).toBe(false);
  });

  it('si no se envía queda sin valor (comportamiento anterior)', async () => {
    const { dto, errors } = await parse({ month: '2026-12' });
    expect(errors).toHaveLength(0);
    expect(dto.approvedAllMonths).toBeUndefined();
  });
});
