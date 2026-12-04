import { Component, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-change-password',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './change-password.html',
})
export class ChangePasswordPage {
  private readonly fb = inject(FormBuilder);
  private readonly auth = inject(AuthService);

  readonly loading = signal(false);
  readonly message = signal<string | null>(null);
  readonly error = signal<string | null>(null);
  readonly backUrl = this.auth.getUser()?.role === 'conductor' ? '/conductor/trips' : '/driver/dashboard';

  readonly form = this.fb.nonNullable.group({
    current_password: ['', Validators.required],
    new_password: ['', [Validators.required, Validators.minLength(8), Validators.maxLength(72)]],
    confirm_password: ['', Validators.required],
  });

  submit(): void {
    if (this.loading()) return;
    this.error.set(null);
    this.message.set(null);
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    const { current_password, new_password, confirm_password } = this.form.getRawValue();
    if (new_password !== confirm_password) {
      this.form.controls.confirm_password.markAsTouched();
      this.error.set('New password and confirmation do not match.');
      return;
    }

    this.loading.set(true);
    this.auth.changePassword(current_password, new_password, confirm_password).subscribe({
      next: (response) => {
        this.message.set(response.message);
        this.form.reset();
        this.loading.set(false);
      },
      error: (err) => {
        this.error.set(err.error?.message ?? 'Could not change your password. Please try again.');
        this.loading.set(false);
      },
    });
  }
}
