import { describe, expect, it } from 'vitest';
import { EmailSchema, NewPasswordSchema, RegisterBodySchema } from '../auth.schema';

describe('EmailSchema', () => {
    it('cắt khoảng trắng và đưa về chữ thường trước khi kiểm tra định dạng', () => {
        expect(EmailSchema.parse('  An@Example.COM ')).toBe('an@example.com');
    });

    it('từ chối email sai định dạng', () => {
        expect(EmailSchema.safeParse('khong-phai-email').success).toBe(false);
    });
});

describe('NewPasswordSchema', () => {
    it('tối thiểu 8 ký tự và bắt buộc đủ chữ hoa, chữ thường, chữ số và ký tự đặc biệt', () => {
        expect(NewPasswordSchema.safeParse('Aa1@567').success).toBe(false);
        expect(NewPasswordSchema.safeParse('12345678').success).toBe(false);
        expect(NewPasswordSchema.safeParse('abcdefgh1!').success).toBe(false);
        expect(NewPasswordSchema.safeParse('ABCDEFGH1!').success).toBe(false);
        expect(NewPasswordSchema.safeParse('Abcdefgh!').success).toBe(false);
        expect(NewPasswordSchema.safeParse('Abcdefgh1').success).toBe(false);
        expect(NewPasswordSchema.safeParse('Abcdef1!').success).toBe(true);
    });

    it('giới hạn tính theo byte (bcrypt chỉ lấy 72 byte đầu)', () => {
        expect(NewPasswordSchema.safeParse(`Aa1!${'a'.repeat(68)}`).success).toBe(true);
        expect(NewPasswordSchema.safeParse(`Aa1!${'a'.repeat(69)}`).success).toBe(false);
        // 'ế' là 3 byte trong UTF-8: 'Ế1!' (5 byte) + 22*'ế' (66 byte) = 71 byte vẫn qua; 23*'ế' = 74 byte bị từ chối.
        expect(NewPasswordSchema.safeParse(`Ế1!${'ế'.repeat(22)}`).success).toBe(true);
        expect(NewPasswordSchema.safeParse(`Ế1!${'ế'.repeat(23)}`).success).toBe(false);
    });
});

describe('RegisterBodySchema', () => {
    it('chuẩn hoá email và họ tên', () => {
        const parsed = RegisterBodySchema.parse({
            email: ' A@X.com ',
            password: 'Password1!',
            displayName: '  An  ',
        });
        expect(parsed).toEqual({
            email: 'a@x.com',
            password: 'Password1!',
            displayName: 'An',
        });
    });
});
