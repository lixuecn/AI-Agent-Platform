import { Form, Input } from 'antd';
import type { ComponentProps } from 'react';
import {
  Controller,
  type Control,
  type FieldValues,
  type Path,
  type UseFormSetError,
} from 'react-hook-form';
import { ApiError } from '../../lib/api-client';

interface FieldProps<T extends FieldValues> {
  control: Control<T>;
  name: Path<T>;
  label: string;
  type?: 'text' | 'password' | 'email';
  autoComplete?: string;
  placeholder?: string;
  inputProps?: ComponentProps<typeof Input>;
}

/** react-hook-form 字段 + antd 表单项：错误信息显示在字段下方并关联 aria-describedby。 */
export function TextField<T extends FieldValues>({
  control,
  name,
  label,
  type = 'text',
  autoComplete,
  placeholder,
}: FieldProps<T>) {
  return (
    <Controller
      control={control}
      name={name}
      render={({ field, fieldState }) => {
        const id = `field-${name}`;
        const Comp = type === 'password' ? Input.Password : Input;
        return (
          <Form.Item
            label={label}
            htmlFor={id}
            validateStatus={fieldState.error ? 'error' : undefined}
            help={fieldState.error?.message}
          >
            <Comp
              {...field}
              value={field.value ?? ''}
              id={id}
              // 不用 type="email"：浏览器原生校验会拦截提交，导致看不到统一的中文错误提示
              type={type === 'password' ? undefined : 'text'}
              inputMode={type === 'email' ? 'email' : undefined}
              autoComplete={autoComplete}
              placeholder={placeholder}
              aria-invalid={!!fieldState.error}
            />
          </Form.Item>
        );
      }}
    />
  );
}

/** 把后端 VALIDATION_FAILED 的字段错误回填到表单；返回是否已处理。 */
export function applyServerErrors<T extends FieldValues>(
  err: unknown,
  setError: UseFormSetError<T>,
): boolean {
  if (!(err instanceof ApiError) || !err.details?.length) return false;
  for (const d of err.details) setError(d.path as Path<T>, { type: 'server', message: d.message });
  return true;
}

export function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : '操作失败，请稍后重试';
}
