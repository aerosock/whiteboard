# Makefile pro kompilaci maturitní práce v LaTeXu
# Střední průmyslová škola a Gymnázium Na Třebešíně

PDF_ENGINE = pdflatex
MAIN = main

.PHONY: all pdf watch clean

all: pdf

# Kompilace hlavní české verze práce (main.pdf)
pdf:
	$(PDF_ENGINE) -interaction=nonstopmode $(MAIN).tex
	$(PDF_ENGINE) -interaction=nonstopmode $(MAIN).tex

# Automatická rekompilace při každém uložení souboru (vyžaduje latexmk)
watch:
	latexmk -pdf -pvc -interaction=nonstopmode $(MAIN).tex

# Smazání dočasných a pomocných souborů
clean:
	rm -f *.aux *.log *.out *.toc *.lof *.lot *.bbl *.blg *.fls *.fdb_latexmk *.synctex.gz
