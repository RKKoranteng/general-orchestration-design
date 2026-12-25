variable "vm_name" {
  description = "Unique name for this run's server"
  type        = string

  validation {
    condition     = can(regex("^shadow-[a-z0-9-]+-[0-9]{14}$", var.vm_name))
    error_message = "The name must look like shadow-<database>-<timestamp>, so it can't match a permanent server."
  }
}

variable "steps_dir" {
  description = "Folder holding the engine and restore steps"
  type        = string
}

variable "restore_backup" {
  description = "False for a rehearsal, which leaves the database empty"
  type        = bool
  default     = true
}
