import { Component, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-reset-password',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './reset-password.html',
})
export class ResetPasswordPage {
  private readonly fb = inject(FormBuilder);
  private readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);

  readonly token = this.route.snapshot.queryParamMap.get('token') ?? '';
  readonly loading = signal(false);
  readonly complete = signal(false);
  readonly error = signal<string | null>(null);
  readonly form = this.fb.nonNullable.group({
    new_password: ['', [Validators.required, Validators.minLength(8), Validators.maxLength(72)]],
    confirm_password: ['', Validators.required],
  });

  submit(): void {
    if (this.loading()) return;
    this.error.set(null);
    if (!this.token) {
      this.error.set('This reset link is invalid or expired. Request a new one.');
      return;
    }
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    const { new_password, confirm_password } = this.form.getRawValue();
    if (new_password !== confirm_password) {
      this.form.controls.confirm_password.markAsTouched();
      this.error.set('New password and confirmation do not match.');
      return;
    }

    this.loading.set(true);
    this.auth.resetPassword(this.token, new_password, confirm_password).subscribe({
      next: () => {
        this.complete.set(true);
        this.loading.set(false);
      },
      error: (err) => {
        this.error.set(err.error?.message ?? 'Could not reset your password. Request a new link.');
        this.loading.set(false);
      },
    });
  }
}
